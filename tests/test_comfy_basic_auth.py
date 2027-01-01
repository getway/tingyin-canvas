# -*- coding: utf-8 -*-
"""ComfyUI 端点 Basic 认证：配置清洗、请求头组装、旧 Bearer 不回归。

运行：python tests/test_comfy_basic_auth.py
"""
from __future__ import annotations

import base64
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
if not os.environ.get("SIMPLE_DATA_DIR"):
    _tmp = Path(tempfile.mkdtemp(prefix="comfy_basic_test_"))
    os.environ["SIMPLE_HOME"] = ""
    os.environ["SIMPLE_DATA_DIR"] = str(_tmp / "data")
    os.environ["SIMPLE_CANVAS_DIR"] = str(_tmp / "data" / "canvases")
    os.environ["SIMPLE_ASSET_DIR"] = str(_tmp / "assets")
    os.environ["SIMPLE_LOG_DIR"] = str(_tmp / "logs")

from app import channels, exec_contract, exec_pool  # noqa: E402


def _cfg(endpoint):
    return exec_contract.normalize({"enabled": True, "endpoints": [endpoint]})


class BasicAuthTests(unittest.TestCase):
    def test_normalize_keeps_basic_fields(self):
        cfg = _cfg({"url": "https://comfy.example.top", "auth_type": "basic",
                    "auth_user": "oneops"})
        ep = cfg["endpoints"][0]
        self.assertEqual(ep["auth_type"], "basic")
        self.assertEqual(ep["auth_user"], "oneops")

    def test_normalize_defaults_bearer_and_clears_user(self):
        ep = _cfg({"url": "http://127.0.0.1:8188", "auth_user": "x"})["endpoints"][0]
        self.assertEqual(ep["auth_type"], "bearer")
        self.assertEqual(ep["auth_user"], "")

    def test_basic_requires_user_without_colon(self):
        for user in ("", "a:b"):
            with self.assertRaises(exec_contract.ExecPoolError):
                _cfg({"url": "https://x.top", "auth_type": "basic",
                      "auth_user": user})

    def test_target_headers_basic_and_bearer(self):
        cfg = _cfg({"url": "https://comfy.example.top", "auth_type": "basic",
                    "auth_user": "oneops"})
        with mock.patch.object(exec_pool.node_secrets, "resolve",
                               return_value="s3cret"):
            target = exec_pool.target_of(cfg["endpoints"][0], cfg, "pid")
        expect = "Basic " + base64.b64encode(b"oneops:s3cret").decode()
        self.assertEqual(target["headers"], {"Authorization": expect})

        cfg2 = _cfg({"url": "https://comfy.example.top"})
        with mock.patch.object(exec_pool.node_secrets, "resolve",
                               return_value="tok"):
            target2 = exec_pool.target_of(cfg2["endpoints"][0], cfg2, "pid")
        self.assertEqual(target2["headers"], {"Authorization": "Bearer tok"})

    def test_target_no_key_no_header(self):
        cfg = _cfg({"url": "https://comfy.example.top", "auth_type": "basic",
                    "auth_user": "oneops"})
        with mock.patch.object(exec_pool.node_secrets, "resolve",
                               return_value=""):
            self.assertEqual(
                exec_pool.target_of(cfg["endpoints"][0], cfg, "pid")["headers"],
                {})

    def test_test_url_sends_basic(self):
        seen = {}

        class FakeResp:
            status_code = 200

        class FakeClient:
            def __init__(self, **kw):
                seen.update(kw)

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def get(self, path):
                seen["path"] = path
                return FakeResp()

        with mock.patch("httpx.Client", FakeClient):
            out = channels.test_url("https://comfy.example.top", "comfyui",
                                    "s3cret", "basic", "oneops")
        self.assertTrue(out["ok"])
        expect = "Basic " + base64.b64encode(b"oneops:s3cret").decode()
        self.assertEqual(seen["headers"], {"Authorization": expect})


if __name__ == "__main__":
    unittest.main(verbosity=2)
