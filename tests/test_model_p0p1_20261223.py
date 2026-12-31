# -*- coding: utf-8 -*-
"""2026-12-23 本地模型/节点 P0+P1 修复判定用例（离线、临时目录）。

- krea2 双模板占位符补齐默认映射（远端 5070Ti 库存核对）；pika 双采
  ship=false 无映射时目录标不可用 + 提交期同步报错，不再 200 入队异步挂。
- h3-continuum 时长是分块数：目录标 unit=chunks，前端按 1/3/6 块摆档。
- kandinsky-sr2 compose 路径倍数 '2'→'x2' 换算（与窄接口同口径）。
- legacy 通道查模型 enabled + vsr 显存守卫解析 params 源文件。
- 渠道点名远程端点但执行池未启用时直派该端点，不回落本机 8188。

运行：python tests/test_model_p0p1_20261223.py
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

_TMP = Path(tempfile.mkdtemp(prefix="model_p0p1_"))
os.environ["SIMPLE_HOME"] = str(_TMP)
os.environ.pop("SIMPLE_DATA_DIR", None)
os.environ.pop("SIMPLE_CANVAS_DIR", None)
os.environ.pop("SIMPLE_MODEL_MAP", None)

from app import channels, exec_pool, gen_api, resource_spec, vsr_guard  # noqa: E402


def _row(model_id):
    rows = gen_api.models(provider="comfy-local")["models"]
    return next(r for r in rows if r["id"] == model_id)


class PlaceholderGateTests(unittest.TestCase):
    def test_krea2_mapped_and_available(self):
        entries = json.loads(
            (ROOT / "workflows/_spec/model_map.default.json")
            .read_text(encoding="utf-8"))["entries"]
        for name in ("model-krea2-unet-raw", "model-krea2-unet-turbo",
                     "model-krea2-clip-qwen3vl", "model-krea2-vae-ema",
                     "model-krea2-vae-qwenimage", "model-seedvr2-unet",
                     "model-krea2-lora-textfusion", "model-krea2-lora-tianmo",
                     "model-krea2-lora-fengqing", "model-krea2-lora-mj",
                     "model-krea2-lora-afterlight"):
            self.assertIn(f"{name}.safetensors", entries)
        for mid in ("builtin/krea2-character", "builtin/krea2-scene"):
            self.assertIsNot(_row(mid).get("available"), False, mid)

    def test_krea2_overlap_is_64(self):
        for name in ("IMG-Krea2-character", "IMG-Krea2-scene"):
            graph = json.loads((ROOT / f"workflows/canvas/{name}.json")
                               .read_text(encoding="utf-8"))
            for node in graph.values():
                if node.get("class_type") in ("VAEEncodeTiled", "VAEDecodeTiled"):
                    self.assertEqual(node["inputs"]["overlap"], 64, name)

    def test_pika_marked_unavailable_in_catalog(self):
        row = _row("builtin/h3-pika-singularity-dual")
        self.assertIs(row.get("available"), False)
        self.assertIn("需自备模型映射", row.get("unavailable_reason") or "")
        self.assertTrue(row.get("missing_model_mapping"))

    def test_pika_submit_rejected_sync_not_queued(self):
        with mock.patch.object(gen_api.tasks, "submit") as sent:
            with self.assertRaises(gen_api.GenError) as ctx:
                gen_api.submit({"model_id": "builtin/h3-pika-singularity-dual",
                                "prompt": "一只猫",
                                "params": {"duration_seconds": 5}})
        self.assertIn("需自备模型映射", str(ctx.exception))
        sent.assert_not_called()

    def test_pika_legacy_submit_rejected_sync(self):
        out = resource_spec.build_request(
            "video", "builtin/h3-pika-singularity-dual",
            {"prompt": "一只猫", "seed": 1, "duration": 5}, {"id": "n1"}, {})
        body = {**out["body"], "prompt": "一只猫", "filled": out["filled"]}
        with mock.patch.object(gen_api.tasks, "submit") as sent:
            with self.assertRaises(gen_api.GenError) as ctx:
                gen_api.submit(body)
        self.assertIn("需自备模型映射", str(ctx.exception))
        sent.assert_not_called()


class ContinuumChunksTests(unittest.TestCase):
    def test_catalog_marks_chunks_unit(self):
        decl = _row("builtin/h3-continuum")["params"]["duration_seconds"]
        self.assertEqual(decl.get("unit"), "chunks")
        self.assertEqual(decl.get("chunk_seconds"), 5)
        self.assertEqual(decl.get("default"), 3)

    def test_frontend_chunk_options(self):
        model_app = (ROOT / "static/js/model-app.js").read_text(encoding="utf-8")
        self.assertIn("durIsChunks", model_app)
        self.assertIn("[1, 3, 6]", model_app)
        self.assertIn("块≈", model_app)
        dock = (ROOT / "static/js/canvas-node-dock.js").read_text(encoding="utf-8")
        self.assertIn("ndDurText", dock)
        self.assertIn("[1, 3, 6]", dock)


class KandinskySr2ComposeTests(unittest.TestCase):
    def _compose(self, factor):
        return resource_spec.build_request(
            "image", "builtin/upscale-kandinsky-sr2",
            {"c_upscale_factor": factor}, {"id": "n1"},
            {"images": ["a.png"]})

    def test_factor_converted_to_node_enum(self):
        for given, want in (("1", "x1"), ("2", "x2"), ("4", "x4"),
                            ("x2", "x2")):
            out = self._compose(given)
            self.assertEqual(out["body"]["params"]["2"]["upscale_factor"], want)
            # filled 保留对外档位写法（'x2' 回递也会被枚举对齐成 '2'）
            self.assertEqual(out["filled"]["c_upscale_factor"], want[1:])

    def test_bad_factor_rejected(self):
        with self.assertRaises(resource_spec.ResourceSpecError):
            self._compose("3")


class LegacyGuardTests(unittest.TestCase):
    def test_disabled_model_rejected_on_legacy(self):
        out = resource_spec.build_request(
            "video", "builtin/vsr-kandinsky-sr2",
            {"source": "a.mp4", "c_scale_factor": "2"}, {"id": "n1"},
            {"videos": ["a.mp4"]})
        body = {**out["body"], "filled": out["filled"]}
        with mock.patch.object(gen_api.tasks, "submit") as sent:
            with self.assertRaises(gen_api.GenError) as ctx:
                gen_api.submit(body)
        self.assertIn("已停用", str(ctx.exception))
        sent.assert_not_called()

    def _legacy_call(self, model_id):
        out = resource_spec.build_request(
            "video", model_id,
            {"source": "big.mp4", "c_scale_factor": "2"}, {"id": "n1"},
            {"videos": ["big.mp4"]})
        body = out["body"]
        wf = body["workflow_json"]
        return (wf, gen_api._spec_entries(wf), dict(body.get("vars") or {}),
                dict(body.get("params") or {}), out["filled"])

    def test_vsr_guard_reads_source_from_params_patch(self):
        wf, entries, variables, patch, filled = self._legacy_call(
            "builtin/vsr-kandinsky-sr2")
        row = {"id": "builtin/vsr-kandinsky-sr2", "enabled": True,
               "workflow": wf}
        # 前提：源文件只在 params 补丁里，vars 只有倍数（旧守卫估不到）
        self.assertNotIn("source_video", variables)
        with mock.patch.object(gen_api.gen_catalog, "by_workflow",
                               return_value=row), \
                mock.patch.object(vsr_guard, "_locate",
                                  return_value=Path(__file__)), \
                mock.patch.object(vsr_guard, "_probe",
                                  return_value=(512, 288, 48)):
            with self.assertRaises(gen_api.GenError) as ctx:
                gen_api._legacy_guard("builtin/vsr-kandinsky-sr2", wf, entries,
                                      variables, patch, filled)
        self.assertIn("爆显存", str(ctx.exception))

    def test_legacy_guard_skips_chunked_vsr(self):
        # FlashVSR / SeedVR2 自带分块/流式解码，不应吃 Kandinsky 的显存守卫
        for mid in ("builtin/vsr-flashvsr", "builtin/vsr-seedvr2"):
            wf, entries, variables, patch, filled = self._legacy_call(mid)
            row = {"id": mid, "enabled": True, "workflow": wf}
            with mock.patch.object(gen_api.gen_catalog, "by_workflow",
                                   return_value=row), \
                    mock.patch.object(vsr_guard, "_locate",
                                      return_value=Path(__file__)), \
                    mock.patch.object(vsr_guard, "_probe",
                                      return_value=(1376, 768, 124)):
                gen_api._legacy_guard(mid, wf, entries, variables, patch,
                                      filled)
            self.assertNotIn("c_tiles_batch_size", variables)


class RoutingTests(unittest.TestCase):
    def test_named_remote_endpoint_dispatches_when_pool_disabled(self):
        cfg = exec_pool.normalize({
            "enabled": False, "mode": "thread",
            "endpoints": [
                {"id": "ep-default", "url": "http://127.0.0.1:8188",
                 "enabled": True},
                {"id": "ep-remote", "url": "https://comfy.example.com",
                 "enabled": True}]})
        with mock.patch.object(exec_pool, "load", return_value=cfg):
            lease = exec_pool.acquire_for(
                {"exec_targets": ["builtin.comfyui:ep-remote"],
                 "root_plugin": "builtin.comfyui"})
        self.assertIsNotNone(lease)
        self.assertEqual(lease.endpoint_id, "ep-remote")
        self.assertEqual(lease.target["base"], "https://comfy.example.com")
        exec_pool.release(lease)  # 直派 lease 无池计数，release 不报错

    def test_ensure_pools_enables_single_remote(self):
        cfg = {"enabled": False, "mode": "thread", "endpoints": [
            {"id": "ep-remote", "url": "https://comfy.example.com",
             "enabled": True}]}
        saved = {}
        with mock.patch.object(channels.exec_pool, "load",
                               return_value=dict(cfg)), \
                mock.patch.object(channels.exec_pool, "save",
                                  side_effect=lambda pid, c: saved.update(c)):
            channels._ensure_pools(["builtin.comfyui:ep-remote"])
        self.assertTrue(saved.get("enabled"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
