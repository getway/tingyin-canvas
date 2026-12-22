# -*- coding: utf-8 -*-
"""2026-12-22 画布全流程 P0+P1 后端修复的判定用例。

- P0：视频/音频（及同形状图片）旧契约提交被「提示词不能为空」误杀——
  提示词在 params 节点补丁 + 顶层 prompt，不在 vars.prompt。
- P1 LoRA：后端契约 loras=[{name, strength, node?, clip_strength?}]
  必须真注入 workflow 的 LoraLoader 节点并带强度；窄接口归一不丢
  node/clip_strength，裸字符串行不静默丢。
- P1 调度：any 不派离线端（所有策略）、全死明确报错不回落本机、
  auto/空跟随全局默认、窄接口 any 与旧契约同口径。

运行：python tests/test_journey_backend_20261222.py（离线、临时目录）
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

_TMP = Path(tempfile.mkdtemp(prefix="journey_backend_"))
os.environ["SIMPLE_HOME"] = str(_TMP)
os.environ.pop("SIMPLE_DATA_DIR", None)
os.environ.pop("SIMPLE_CANVAS_DIR", None)

from app import (app_exec, channels, exec_pool, gen_api, lora_inject,  # noqa: E402
                 lora_lib, resource_spec, workflows)

# 三类模板的真实 compose 形状：prompt 落 params 节点补丁，vars 无 prompt。
CASES = [
    ("image", "builtin/qwen21-turbo-t2i", {"prompt": "一只猫", "seed": 1}),
    ("video", "builtin/h3-lossless",
     {"prompt": "猫在跑", "seed": 1, "duration": 5,
      "aspect_ratio": "16:9", "megapixels": 0.5}),
    ("audio", "builtin/audio-voiceclone-qwen3",
     {"prompt": "你好世界", "seed": 1, "source": "ref.wav",
      "c_ref_seconds": 5}),
]


def _legacy_body(cls, tool, values, node=None):
    out = resource_spec.build_request(cls, tool, values, node or {"id": "n1"}, {})
    body = dict(out["body"])
    body["prompt"] = values["prompt"]
    body["filled"] = out["filled"]
    body["snapshot"] = {"node_id": "n1"}
    return body


class LegacyPromptTests(unittest.TestCase):
    """P0：真提示词放行、空提示词仍拦截，图/视频/音频三类。"""

    def test_real_prompt_in_params_patch_passes(self):
        for cls, tool, values in CASES:
            with self.subTest(cls=cls):
                body = _legacy_body(cls, tool, values)
                self.assertNotIn("prompt", body.get("vars") or {},
                                 "前提：旧契约 vars 里没有 prompt")
                with mock.patch.object(gen_api.tasks, "submit",
                                       return_value={"task_id": "t1"}) as sent:
                    out = gen_api.submit(body)
                self.assertEqual(out["task_id"], "t1")
                sent.assert_called_once()

    def test_empty_prompt_still_rejected(self):
        for cls, tool, values in CASES:
            with self.subTest(cls=cls):
                body = _legacy_body(cls, tool, values)
                body["prompt"] = "  "
                body["filled"] = {**body["filled"], "prompt": ""}
                for bucket in (body.get("params") or {}).values():
                    if isinstance(bucket, dict):
                        for key in list(bucket):
                            if bucket[key] == values["prompt"]:
                                bucket[key] = ""
                with mock.patch.object(gen_api.tasks, "submit") as sent:
                    with self.assertRaises(gen_api.GenError) as ctx:
                        gen_api.submit(body)
                self.assertIn("提示词不能为空", str(ctx.exception))
                sent.assert_not_called()

    def test_top_level_prompt_alone_passes(self):
        # params 补丁被补丁层改写丢了落点时，顶层 prompt 仍是真提示词。
        body = _legacy_body(*CASES[1])
        for bucket in (body.get("params") or {}).values():
            if isinstance(bucket, dict):
                for key in list(bucket):
                    if bucket[key] == CASES[1][2]["prompt"]:
                        del bucket[key]
        with mock.patch.object(gen_api.tasks, "submit",
                               return_value={"task_id": "t2"}):
            self.assertEqual(gen_api.submit(body)["task_id"], "t2")


class LoraBackendTests(unittest.TestCase):
    """P1：提交体带 loras 时 workflow 必须含 LoraLoader + 强度。"""

    def test_legacy_body_loras_injected_into_workflow(self):
        node = {"id": "n1",
                "loras": [{"name": "style/test.safetensors", "strength": 0.65}]}
        body = _legacy_body("image", "builtin/qwen21-turbo-t2i",
                            {"prompt": "一只猫", "seed": 1}, node)
        self.assertEqual(body["loras"][0]["name"], "style/test.safetensors")
        with mock.patch.object(lora_lib, "names", return_value=[]):
            wf, meta = workflows.build_workflow(body)
        hits = [v for v in wf.values()
                if "Lora" in str(v.get("class_type"))
                and v["inputs"].get("lora_name") == "style/test.safetensors"]
        self.assertEqual(len(hits), 1)
        self.assertEqual(hits[0]["inputs"]["strength_model"], 0.65)
        self.assertTrue((meta.get("spec") or {}).get("loras"))

    def test_narrow_loras_keep_node_and_clip_strength(self):
        rows = gen_api._loras_of(
            {"loras": [{"name": "a.safetensors", "strength": 0.5,
                        "node": "145", "clip_strength": 0.4},
                       "b.safetensors",
                       {"lora_name": "c.safetensors", "strength": 1.1}]}, {})
        self.assertEqual(rows[0]["node"], "145")
        self.assertEqual(rows[0]["clip_strength"], 0.4)
        self.assertEqual([r["name"] for r in rows],
                         ["a.safetensors", "b.safetensors", "c.safetensors"])

    def test_collect_accepts_bare_string_rows(self):
        rows = lora_inject.collect({}, {"loras": ["x.safetensors",
                                                  {"lora_name": "y.safetensors",
                                                   "strength": 0.3}]})
        self.assertEqual([(r["name"], r["strength"]) for r in rows],
                         [("x.safetensors", lora_inject.DEFAULT_STRENGTH),
                          ("y.safetensors", 0.3)])


def _pool(policy="round_robin"):
    cfg = exec_pool.normalize({
        "enabled": True, "mode": "thread", "load_policy": policy,
        "probe_remote": True,
        "endpoints": [
            {"id": "ep-local", "url": "http://127.0.0.1:8188", "enabled": True},
            {"id": "ep-remote", "url": "https://remote.example.com",
             "enabled": True},
        ]})
    return exec_pool.Pool("builtin.comfyui", cfg)


def _status(online_ids):
    def fake(keys, endpoints=None):
        return {k: {"key": k, "online": k.rsplit(":", 1)[-1] in online_ids,
                    "queue": 0} for k in keys}
    return fake


class SchedulingTests(unittest.TestCase):
    """P1：any 不派离线、全死报错、auto 跟随全局默认。"""

    def test_any_skips_offline_for_every_policy(self):
        for policy in ("round_robin", "weighted", "first_available",
                       "least_queue"):
            with self.subTest(policy=policy):
                pool = _pool(policy)
                with mock.patch.object(exec_pool, "status_many",
                                       _status({"ep-remote"})):
                    picks = [pool.select()["id"] for _ in range(4)]
                self.assertEqual(picks, ["ep-remote"] * 4)

    def test_all_dead_acquire_for_raises_instead_of_local_fallback(self):
        pool = _pool()
        with mock.patch.object(exec_pool, "pool_for", return_value=pool), \
                mock.patch.object(exec_pool, "status_many", _status(set())):
            with self.assertRaises(exec_pool.ExecPoolError) as ctx:
                exec_pool.acquire_for(
                    {"exec_targets": ["builtin.comfyui:ep-local",
                                      "builtin.comfyui:ep-remote"],
                     "root_plugin": "builtin.comfyui"})
        self.assertIn("没有派单", str(ctx.exception))

    def test_expand_auto_follows_global_default(self):
        reg = {"default": "ch-remote", "default_explicit": True,
               "channels": [{"id": "ch-remote", "protocol": "comfyui",
                             "enabled": True,
                             "nodes": ["builtin.comfyui:ep-remote"]}]}
        with mock.patch.object(channels, "load", return_value=reg), \
                mock.patch.object(channels, "available_keys",
                                  return_value={"builtin.comfyui:ep-local",
                                                "builtin.comfyui:ep-remote"}):
            self.assertEqual(channels.expand("auto"),
                             ["builtin.comfyui:ep-remote"])
            self.assertEqual(channels.expand(""),
                             ["builtin.comfyui:ep-remote"])
        reg["default_explicit"] = False
        reg["default"] = channels.LOCAL_ID
        with mock.patch.object(channels, "load", return_value=reg), \
                mock.patch.object(channels, "available_keys",
                                  return_value={"builtin.comfyui:ep-local",
                                                "builtin.comfyui:ep-remote"}):
            # 没表态：跟随执行端配置全池，而不是钉死 ch-local 本机
            self.assertEqual(set(channels.expand("auto")),
                             {"builtin.comfyui:ep-local",
                              "builtin.comfyui:ep-remote"})

    def test_resolve_run_any_spans_pool_auto_follows_global(self):
        keys = ["builtin.comfyui:ep-local", "builtin.comfyui:ep-remote"]
        with mock.patch.object(channels, "expand", return_value=keys), \
                mock.patch.object(app_exec, "valid_keys",
                                  return_value=set(keys)):
            self.assertEqual(
                app_exec.resolve_run({"id": "builtin/x"}, "any"), keys)
        with mock.patch.object(app_exec, "resolve",
                               return_value=["builtin.comfyui:ep-remote"]):
            self.assertEqual(
                app_exec.resolve_run({"id": "builtin/x"}, "auto"),
                ["builtin.comfyui:ep-remote"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
