# -*- coding: utf-8 -*-
"""助手带参考提交：长超时 + 失败原因回传（2026-12-25 实测回归）。"""
import importlib.util
import os
import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

spec = importlib.util.spec_from_file_location(
    "listening_bridge", ROOT / "scripts" / "listening_bridge.py")
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)


class SubmitTimeoutTest(unittest.TestCase):
    def test_submit_timeout_longer_than_generic(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("LISTENING_SUBMIT_TIMEOUT", None)
            self.assertGreaterEqual(bridge.submit_timeout(), 300)

    def test_generation_submit_uses_submit_timeout(self):
        seen = {}
        def fake(method, path, payload=None, query=None, timeout=None):
            seen.update(method=method, path=path, timeout=timeout)
            return {"task_id": "t1"}
        with mock.patch.object(bridge, "request_json", fake):
            bridge.generation_submit_tool({"model_id": "m", "refs": {"images": ["a.png"]}})
        self.assertEqual(seen["timeout"], bridge.submit_timeout())
        self.assertGreater(seen["timeout"], bridge.request_timeout())


class ErrorPropagationTest(unittest.TestCase):
    def test_error_reason_reaches_summary_and_data(self):
        from app import agent_server_tools as tools
        fake_bridge = mock.Mock()
        fake_bridge.TOOLS = [{"name": "generation_submit", "description": "",
                              "inputSchema": {"type": "object", "properties": {}}}]
        fake_bridge.call_tool.return_value = {
            "content": [{"type": "text",
                         "text": "HTTP 400: 不支持参数 duration；可用：duration_seconds"}],
            "isError": True}
        with mock.patch.object(tools, "_bridge", return_value=fake_bridge):
            result = tools.execute("generation_submit", {"model_id": "m"}, True)
        self.assertFalse(result["ok"])
        self.assertIn("duration_seconds", result["summary"])
        self.assertIn("duration_seconds", result["data"]["error"])


if __name__ == "__main__":
    unittest.main()
