# -*- coding: utf-8 -*-
"""2026-12-22 全功能测试修复的判定用例（报告排序 1–6）。

运行：python tests/test_fulltest_20261222.py（离线、临时目录，不联网）
"""
from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

_TMP = Path(tempfile.mkdtemp(prefix="fulltest_fix_"))
os.environ["SIMPLE_HOME"] = str(_TMP)
os.environ.pop("SIMPLE_DATA_DIR", None)
os.environ.pop("SIMPLE_CANVAS_DIR", None)

from app import (agent_store, canvas_graph, canvas_store, channels,  # noqa: E402
                 exec_contract, exec_pool, gen_api, lora_lib, vsr_guard,
                 workflow_spec)
from fastapi import HTTPException  # noqa: E402


def _eps(n, enabled=True, start=0):
    return [{"id": f"ep-{i}", "url": f"http://10.0.0.{i}:8188",
             "label": f"m{i}", "enabled": enabled}
            for i in range(start, start + n)]


class EndpointQuotaTests(unittest.TestCase):
    """1. 执行端配满无解：可删、停用释放、删渠道清槽、报错给解法。"""

    def test_disabled_releases_quota(self):
        rows = _eps(8) + _eps(1, enabled=False, start=99)
        cfg = exec_contract.normalize({"enabled": True, "endpoints": rows})
        self.assertEqual(len(cfg["endpoints"]), 9)

    def test_full_error_gives_remedy(self):
        with self.assertRaises(exec_contract.ExecPoolError) as ctx:
            exec_contract.normalize({"enabled": True, "endpoints": _eps(9)})
        msg = str(ctx.exception)
        self.assertIn("9/8", msg)
        self.assertIn("停用或删除", msg)

    def test_delete_endpoint_and_last_guard(self):
        pid = "builtin.comfyui"
        exec_pool.save(pid, {"enabled": True, "endpoints": _eps(2)})
        out = exec_pool.delete_endpoint(pid, "ep-1")
        self.assertTrue(out["ok"])
        self.assertEqual(len(exec_pool.load(pid)["endpoints"]), 1)
        with self.assertRaises(exec_contract.ExecPoolError):
            exec_pool.delete_endpoint(pid, "ep-0")

    def test_delete_channel_clears_exclusive_endpoint(self):
        pid = "builtin.comfyui"
        exec_pool.save(pid, {"enabled": True, "endpoints": [
            {"id": "ep-local", "url": "http://127.0.0.1:8188", "enabled": True},
            {"id": "ep-cloud", "url": "http://10.9.9.9:8188", "enabled": True}]})
        made = channels.create({"name": "云机", "nodes": [f"{pid}:ep-cloud"]})
        out = channels.delete(made["channel"])
        self.assertEqual(out["removed_endpoints"], [f"{pid}:ep-cloud"])
        urls = [e["url"] for e in exec_pool.load(pid)["endpoints"]]
        self.assertNotIn("http://10.9.9.9:8188", urls)

    def test_delete_node_removes_channel_refs(self):
        pid = "builtin.comfyui"
        exec_pool.save(pid, {"enabled": True, "endpoints": [
            {"id": "ep-local", "url": "http://127.0.0.1:8188", "enabled": True},
            {"id": "ep-x", "url": "http://10.8.8.8:8188", "enabled": True}]})
        made = channels.create({"name": "x机", "nodes": [f"{pid}:ep-x"]})
        channels.delete_node(f"{pid}:ep-x")
        reg = channels.load()
        hit = next(c for c in reg["channels"] if c["id"] == made["channel"])
        self.assertNotIn(f"{pid}:ep-x", hit["nodes"])

    def test_ninth_node_not_silently_truncated(self):
        with self.assertRaises(channels.ChannelError) as ctx:
            channels._cap_nodes([f"p:ep-{i}" for i in range(9)])
        self.assertIn("没有保存", str(ctx.exception))

    def test_enable_when_full_rejected_with_remedy(self):
        pid = "builtin.comfyui"
        rows = _eps(8) + [{"id": "ep-off", "url": "http://10.7.7.7:8188",
                           "enabled": False}]
        exec_pool.save(pid, {"enabled": True, "endpoints": rows})
        with self.assertRaises(channels.ChannelError) as ctx:
            channels.set_node_enabled(f"{pid}:ep-off", True)
        self.assertIn("已满", str(ctx.exception))


class LoraChannelTests(unittest.TestCase):
    """2. LoRA 清单跟随渠道，不回落本机。"""

    def test_remote_channel_enumerates_remote(self):
        pid = "builtin.comfyui"
        exec_pool.save(pid, {"enabled": True, "endpoints": [
            {"id": "ep-local", "url": "http://127.0.0.1:8188", "enabled": True},
            {"id": "ep-remote", "url": "https://remote.example.com",
             "enabled": True}]})
        made = channels.create({"name": "远程", "nodes": [f"{pid}:ep-remote"]})
        seen = {}

        def fake_enum(targets=None):
            seen["bases"] = [t["base"] for t in (targets or [])]
            return ["remote-lora.safetensors"]

        with mock.patch.object(lora_lib, "_enum_names", side_effect=fake_enum):
            data = lora_lib.library(fresh=True, channel=made["channel"])
        self.assertEqual(seen["bases"], ["https://remote.example.com"])
        self.assertEqual(data["total"], 1)
        self.assertTrue(data["comfy"]["remote"])
        self.assertEqual(data["dirs"], [])  # 远程不扫本机目录

    def test_unknown_channel_rejected_not_fallback(self):
        with self.assertRaises(ValueError):
            lora_lib.library(fresh=True, channel="ch-nope-404")


class UpscaleTests(unittest.TestCase):
    """3. 超分倍数多落点 + 显存预检 + 图像 SR2 新节点。"""

    def test_scale_factor_public_name_accepted(self):
        model = {"id": "builtin/vsr-kandinsky-sr2", "provider": "comfy-local",
                 "workflow": "canvas/VID-Upscale-KandinskyVSR2.json",
                 "params": {}}
        req = gen_api._local_request(model, {
            "params": {"c_scale_factor": "4"},
            "refs": {"videos": ["clip.mp4"]}})
        self.assertEqual(req["vars"]["c_scale_factor"], "4")

    def test_catalog_keeps_scale_factor_param(self):
        rows = gen_api.models()["models"]
        vsr = next(r for r in rows if r["id"] == "builtin/vsr-kandinsky-sr2")
        self.assertIn("c_scale_factor", vsr["params"])

    def test_vsr_guard_blocks_oom_size(self):
        est = vsr_guard.estimate(512, 288, 48, "2")
        self.assertGreater(est["pixel_frames"], vsr_guard.MAX_PIXEL_FRAMES)
        variables = {"c_scale_factor": "2", "c_tiles_batch_size": 4,
                     "source_video": "x.mp4"}
        with mock.patch.object(vsr_guard, "_locate", return_value=Path("x.mp4")), \
                mock.patch.object(vsr_guard, "_probe", return_value=(512, 288, 48)):
            with self.assertRaises(vsr_guard.VsrTooBig) as ctx:
                vsr_guard.check(variables)
        msg = str(ctx.exception)
        self.assertIn("爆显存", msg)
        self.assertIn("SeedVR2", msg)  # 指出可直接整段跑的分块引擎
        self.assertIn("分块批大小已自动降到 1", msg)
        self.assertEqual(variables["c_tiles_batch_size"], 1)  # 自动降档

    def test_vsr_guard_message_omits_reduce_when_already_low(self):
        variables = {"c_scale_factor": "2", "c_tiles_batch_size": 1,
                     "source_video": "x.mp4"}
        with mock.patch.object(vsr_guard, "_locate", return_value=Path("x.mp4")), \
                mock.patch.object(vsr_guard, "_probe", return_value=(512, 288, 48)):
            with self.assertRaises(vsr_guard.VsrTooBig) as ctx:
                vsr_guard.check(variables)
        self.assertNotIn("已自动降到 1", str(ctx.exception))

    def test_vsr_guard_small_max_frames_does_not_advise_cutting(self):
        # 1376×768、124 帧、2 档：max_frames 仅 4，提示切短属无效解法
        variables = {"c_scale_factor": "2", "c_tiles_batch_size": 1,
                     "source_video": "x.mp4"}
        with mock.patch.object(vsr_guard, "_locate", return_value=Path("x.mp4")), \
                mock.patch.object(vsr_guard, "_probe",
                                  return_value=(1376, 768, 124)):
            with self.assertRaises(vsr_guard.VsrTooBig) as ctx:
                vsr_guard.check(variables)
        msg = str(ctx.exception)
        self.assertIn("切短不可行", msg)
        self.assertNotIn("切到约 4 帧以内", msg)

    def test_vsr_guard_skips_chunked_engines(self):
        for mid, wf in (
                ("builtin/vsr-seedvr2", "canvas/VID-Upscale-SeedVR2.json"),
                ("builtin/vsr-flashvsr", "canvas/VID-Upscale-FlashVSR.json")):
            variables = {"c_scale_factor": "2", "source_video": "x.mp4"}
            with mock.patch.object(vsr_guard, "_locate",
                                   return_value=Path("x.mp4")), \
                    mock.patch.object(vsr_guard, "_probe",
                                      return_value=(1376, 768, 124)):
                est = vsr_guard.check(
                    variables, model={"id": mid, "workflow": wf})
            self.assertIsNone(est, mid)  # 分块/流式引擎不归 Kandinsky 守卫管
            self.assertNotIn("c_tiles_batch_size", variables)

    def test_vsr_guard_seedvr2_narrow_request_passes(self):
        model = {"id": "builtin/vsr-seedvr2", "provider": "comfy-local",
                 "workflow": "canvas/VID-Upscale-SeedVR2.json", "params": {}}
        with mock.patch.object(vsr_guard, "_locate", return_value=Path("x.mp4")), \
                mock.patch.object(vsr_guard, "_probe",
                                  return_value=(1376, 768, 124)):
            req = gen_api._local_request(model, {
                "params": {"c_scale_factor": "2"},
                "refs": {"videos": ["x.mp4"]}})
        self.assertEqual(req["vars"]["c_scale_factor"], "2")
        self.assertNotIn("c_tiles_batch_size", req["vars"])

    def test_vsr_guard_kandinsky_still_blocks_narrow_request(self):
        model = {"id": "builtin/vsr-kandinsky-sr2", "provider": "comfy-local",
                 "workflow": "canvas/VID-Upscale-KandinskyVSR2.json", "params": {}}
        with mock.patch.object(vsr_guard, "_locate", return_value=Path("x.mp4")), \
                mock.patch.object(vsr_guard, "_probe",
                                  return_value=(1376, 768, 124)):
            with self.assertRaises(gen_api.GenError) as ctx:
                gen_api._local_request(model, {
                    "params": {"c_scale_factor": "2"},
                    "refs": {"videos": ["x.mp4"]}})
        self.assertIn("SeedVR2", str(ctx.exception))

    def test_image_sr2_template_new_node(self):
        import json
        tpl = json.loads((ROOT / "workflows/canvas/IMG-Upscale-KandinskySR2.json")
                         .read_text(encoding="utf-8"))
        classes = [n["class_type"] for n in tpl.values()]
        self.assertIn("KandinskyImageSR2Upscale", classes)
        self.assertNotIn("VAELoader", classes)
        self.assertNotIn("KandinskyImageSR2Loader", classes)
        self.assertEqual(tpl["2"]["inputs"]["upscale_factor"], "x4")
        self.assertEqual(workflow_spec.scale_value({"kind": "sr2_factor"}, "2"), "x2")


class SyncValidationTests(unittest.TestCase):
    """4. 提交同步校验 + 时长口径。"""

    def _model(self):
        return {"id": "builtin/h3-single", "provider": "comfy-local",
                "workflow": "canvas/H3-02_通用模板_单采.json",
                "params": {"megapixels": {"label": "百万像素", "min": 0.1,
                                          "max": 4.2}}}

    def test_duration_over_limit_sync_error(self):
        with self.assertRaises(gen_api.GenError) as ctx:
            gen_api._local_request(self._model(), {
                "prompt": "一只猫", "params": {"duration_seconds": 20}})
        self.assertIn("15", str(ctx.exception))
        self.assertIn("分段", str(ctx.exception))

    def test_megapixels_over_catalog_max(self):
        with self.assertRaises(gen_api.GenError):
            gen_api._local_request(self._model(), {
                "prompt": "一只猫", "params": {"megapixels": 10}})

    def test_seed_below_minus_one(self):
        with self.assertRaises(gen_api.GenError):
            gen_api._local_request(self._model(), {
                "prompt": "一只猫", "params": {"seed": -2}})

    def test_empty_prompt(self):
        with self.assertRaises(gen_api.GenError) as ctx:
            gen_api._local_request(self._model(), {"prompt": "  "})
        self.assertIn("提示词不能为空", str(ctx.exception))

    def test_continuum_chunks_not_seconds(self):
        spec = workflow_spec.load("canvas/WF-17-h3-continuum.json")
        entry = spec["entries"]["duration_seconds"]
        self.assertEqual(entry["def"]["max"], 16)
        self.assertIn("分块数", entry["def"]["label"])
        workflow_spec.coerce(dict(entry["def"], id="duration_seconds"), 16)

    def test_frames_15s_not_truncated(self):
        frames = workflow_spec.scale_value({"kind": "frames_17k5", "fps": 24}, 15)
        self.assertEqual(frames, 362)


class AgentTemperatureTests(unittest.TestCase):
    """5. 助手温度/max_tokens 三态保存。"""

    def test_temperature_tristate(self):
        self.assertEqual(agent_store.sanitize({})["temperature"], 0.7)
        self.assertIsNone(agent_store.sanitize({"temperature": None})["temperature"])
        self.assertIsNone(agent_store.sanitize({"temperature": ""})["temperature"])
        self.assertEqual(agent_store.sanitize({"temperature": 0})["temperature"], 0)
        self.assertEqual(agent_store.sanitize({"temperature": 1})["temperature"], 1)
        self.assertEqual(agent_store.sanitize({"max_tokens": 4096})["max_tokens"], 4096)

    def test_settings_ui_has_inputs(self):
        js = (ROOT / "static/js/settings-modal.js").read_text(encoding="utf-8")
        self.assertIn("smAgTemp", js)
        self.assertIn("smAgMaxTokens", js)
        self.assertIn("payload.temperature", js)


class CanvasGraphTests(unittest.TestCase):
    """6. PUT/import 图结构校验。"""

    NODES = [{"id": "a"}, {"id": "b"}, {"id": "c"}]

    def test_cycle_rejected(self):
        with self.assertRaises(canvas_graph.GraphError) as ctx:
            canvas_graph.validate(self.NODES, [
                {"id": "1", "from": "a", "to": "b"},
                {"id": "2", "from": "b", "to": "a"}])
        self.assertIn("环路", str(ctx.exception))

    def test_dangling_self_dup_rejected(self):
        for conns in ([{"id": "1", "from": "a", "to": "ghost"}],
                      [{"id": "1", "from": "a", "to": "a"}],
                      [{"id": "1", "from": "a", "to": "b"},
                       {"id": "1", "from": "b", "to": "c"}]):
            with self.assertRaises(canvas_graph.GraphError):
                canvas_graph.validate(self.NODES, conns)

    def test_put_and_import_reject(self):
        canvas = canvas_store.new_canvas(title="图校验")
        bad = {"nodes": self.NODES,
               "connections": [{"id": "1", "from": "a", "to": "b"},
                               {"id": "2", "from": "b", "to": "a"}]}
        with self.assertRaises(HTTPException) as ctx:
            canvas_store.save_nodes(canvas["id"], bad)
        self.assertEqual(ctx.exception.status_code, 400)
        with self.assertRaises(HTTPException):
            canvas_store.import_canvas({"title": "坏图", **bad})
        # 合法图照常保存
        ok = canvas_store.save_nodes(canvas["id"], {
            "nodes": self.NODES,
            "connections": [{"id": "1", "from": "a", "to": "b"}]})
        self.assertEqual(len(ok["connections"]), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
