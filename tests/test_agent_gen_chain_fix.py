# -*- coding: utf-8 -*-
"""助手生成链路修复回归（2026-12-25 GLM 一站式实测发现的五类问题）。

覆盖：顶层参数收编/不支持参数报错、幂等防重复提交、桥派生幂等键与
超时勿重试、体检按派单渠道判定、卡片摘要读 executor.online、
原生工具清单不再重复下发 sys.check。全部离线 mock，不联网不生成。
"""
from __future__ import annotations

import importlib.util
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
os.environ.setdefault("SIMPLE_DATA_DIR",
                      tempfile.mkdtemp(prefix="gen-chain-fix-"))

from app import agent_server_tools as ast  # noqa: E402
from app import app_exec, gen_api  # noqa: E402
from app.agent_providers import openai_http  # noqa: E402

_spec = importlib.util.spec_from_file_location(
    "listening_bridge", ROOT / "scripts" / "listening_bridge.py")
bridge = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bridge)

MODEL = {"id": "builtin/qwen21-turbo-t2i", "label": "Q21",
         "workflow": "canvas/IMG-Qwen21Turbo-t2i.json",
         "params": {"prompt": {}, "seed": {}, "aspect_ratio": {},
                    "megapixels": {}}}


class HoistParamsTest(unittest.TestCase):
    def test_top_level_params_hoisted_into_params(self):
        payload = {"model_id": MODEL["id"], "prompt": "茶盏",
                   "aspect_ratio": "16:9 (Widescreen)",
                   "megapixels": 0.5, "seed": 20261225}
        out = gen_api._hoist_top_level_params(MODEL, payload)
        self.assertEqual(out["params"]["aspect_ratio"], "16:9 (Widescreen)")
        self.assertEqual(out["params"]["megapixels"], 0.5)
        self.assertEqual(out["params"]["seed"], 20261225)

    def test_unsupported_generic_param_rejected_with_available(self):
        with self.assertRaises(gen_api.GenError) as ctx:
            gen_api._hoist_top_level_params(
                MODEL, {"model_id": MODEL["id"], "duration": 5})
        self.assertIn("duration", str(ctx.exception))
        self.assertIn("aspect_ratio", str(ctx.exception))

    def test_conflicting_top_and_params_rejected(self):
        with self.assertRaises(gen_api.GenError):
            gen_api._hoist_top_level_params(
                MODEL, {"seed": 1, "params": {"seed": 2}})

    def test_protocol_keys_untouched(self):
        payload = {"model_id": "m", "channel_id": "ch-x",
                   "idempotency_key": "k", "params": {"seed": 1}}
        out = gen_api._hoist_top_level_params(MODEL, payload)
        self.assertEqual(out["params"], {"seed": 1})

    def test_vars_wrong_param_name_rejected(self):
        with self.assertRaises(gen_api.GenError) as ctx:
            gen_api._local_request(
                MODEL, {"prompt": "x", "vars": {"duration": 5}})
        self.assertIn("duration", str(ctx.exception))


class IdempotencyTest(unittest.TestCase):
    def setUp(self):
        gen_api._idem_registry.clear()

    def test_concurrent_same_key_single_submit(self):
        calls = []

        def slow(payload):
            calls.append(payload)
            time.sleep(0.3)
            return {"task_id": "task_1", "status": "queued"}

        results = []
        with mock.patch.object(gen_api, "_submit_once", slow):
            threads = [threading.Thread(
                target=lambda: results.append(gen_api.submit(
                    {"model_id": "m", "idempotency_key": "k1"})))
                for _ in range(3)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
        self.assertEqual(len(calls), 1)
        self.assertEqual({r["task_id"] for r in results}, {"task_1"})
        self.assertEqual(sum(1 for r in results if r.get("deduplicated")), 2)

    def test_failed_submit_can_retry_same_key(self):
        attempts = []

        def flaky(payload):
            attempts.append(1)
            if len(attempts) == 1:
                raise gen_api.GenError("不支持参数 duration")
            return {"task_id": "task_2", "status": "queued"}

        with mock.patch.object(gen_api, "_submit_once", flaky):
            with self.assertRaises(gen_api.GenError):
                gen_api.submit({"model_id": "m", "idempotency_key": "k2"})
            out = gen_api.submit({"model_id": "m", "idempotency_key": "k2"})
        self.assertEqual(out["task_id"], "task_2")

    def test_no_key_no_dedupe(self):
        with mock.patch.object(
                gen_api, "_submit_once",
                return_value={"task_id": "t", "status": "queued"}) as once:
            gen_api.submit({"model_id": "m"})
            gen_api.submit({"model_id": "m"})
        self.assertEqual(once.call_count, 2)


class BridgeIdempotencyTest(unittest.TestCase):
    def _capture(self, args):
        seen = {}

        def fake(method, path, payload=None, query=None, timeout=None):
            seen.update(payload=payload, timeout=timeout)
            return {"task_id": "t1"}

        with mock.patch.object(bridge, "request_json", fake):
            bridge.generation_submit_tool(args)
        return seen

    def test_key_derived_from_content_stably(self):
        args = {"model_id": "m", "prompt": "x",
                "params": {"seed": 1}, "refs": {"images": ["a.png"]}}
        first = self._capture(dict(args))["payload"]["idempotency_key"]
        second = self._capture(dict(args))["payload"]["idempotency_key"]
        other = self._capture({**args, "params": {"seed": 2}}
                              )["payload"]["idempotency_key"]
        self.assertTrue(first.startswith("bridge-"))
        self.assertEqual(first, second)
        self.assertNotEqual(first, other)

    def test_explicit_key_preserved(self):
        seen = self._capture({"model_id": "m", "idempotency_key": "mine"})
        self.assertEqual(seen["payload"]["idempotency_key"], "mine")

    def test_timeout_says_do_not_retry_and_carries_key(self):
        def boom(method, path, payload=None, query=None, timeout=None):
            raise RuntimeError("请求超时（600 秒）：服务端可能仍在处理，"
                               "不要直接重试，先查任务列表确认是否已创建")

        with mock.patch.object(bridge, "request_json", boom):
            with self.assertRaises(RuntimeError) as ctx:
                bridge.generation_submit_tool({"model_id": "m"})
        self.assertIn("task_list", str(ctx.exception))
        self.assertIn("idempotency_key=bridge-", str(ctx.exception))

    def test_schema_has_channel_and_param_guidance(self):
        row = next(r for r in bridge.TOOLS if r["name"] == "generation_submit")
        props = row["inputSchema"]["properties"]
        self.assertIn("channel_id", props)
        self.assertIn("idempotency_key", props)
        self.assertIn("params", row["description"])


class DispatchStatusTest(unittest.TestCase):
    def test_online_follows_dispatch_channel_not_local(self):
        targets = [{"label": "本机", "base": "http://127.0.0.1:8188",
                    "headers": {}},
                   {"label": "5070Ti", "base": "https://remote.example",
                    "headers": {"Authorization": "Basic x"}}]
        with mock.patch.object(app_exec, "channel_keys",
                               return_value=["p:local", "p:remote"]), \
                mock.patch.object(app_exec, "target_of_keys",
                                  return_value=targets), \
                mock.patch("app.comfy.alive",
                           side_effect=lambda t, timeout=2.0:
                           "remote" in t["base"]):
            status = app_exec.dispatch_status()
        self.assertTrue(status["online"])
        self.assertEqual(status["url"], "https://remote.example")
        self.assertEqual([r["online"] for r in status["targets"]],
                         [False, True])
        self.assertNotIn("headers", status["targets"][1])


class SummaryAndDedupeTest(unittest.TestCase):
    def test_status_summary_reads_executor_online(self):
        text = ast._summary("listening_status", {
            "executor": {"online": True, "channel_name": "5070Ti"}})
        self.assertIn("在线", text)
        self.assertIn("5070Ti", text)

    def test_native_tools_no_duplicate_syscheck(self):
        agent = {"capabilities": {"read": True, "write": True}}
        names = [r["function"]["name"]
                 for r in openai_http.native_tools(agent)]
        self.assertIn("listening_status", names)
        self.assertNotIn("sys.check", names)


if __name__ == "__main__":
    unittest.main()
