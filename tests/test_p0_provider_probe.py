# -*- coding: utf-8 -*-
"""模型接入 probe 不假绿（P0-4.5）：200 的 HTML 首页不算「目录连通」。

以前 `model_protocol.probe` 只看状态码：base_url 少了 `/v1` 时
`GET /models` 打到官网首页 / SPA 兜底页，200 + 一整页 HTML 也判 ok，
用户看到「测试通过」却一个型号都拉不到。现在判据是响应必须是可解析
JSON、路径指向目录时结构还得像模型列表。

全部 mock `_send`，不联网、不起服务。
"""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app import model_protocol  # noqa: E402

PROVIDER = {"base": "https://api.example.invalid/v1"}


def _probe(status: int, text: str, ctype: str = "application/json",
           path: str = "/models") -> dict:
    with mock.patch.object(model_protocol, "_send",
                           return_value=(status, text, ctype)) as send:
        result = model_protocol.probe(dict(PROVIDER), path, "GET", "sk-test")
    assert send.call_count == 1
    return result


class ProbeCatalogTests(unittest.TestCase):
    def test_html_200_is_not_connected(self):
        """官网首页 / SPA 兜底：200 + HTML 必须判失败，并说清多半少了 /v1。"""
        result = _probe(200, "<!DOCTYPE html><html><head><title>官网</title>"
                             "</head><body>欢迎</body></html>",
                        ctype="text/html; charset=utf-8")
        self.assertFalse(result["ok"])
        self.assertEqual(result["status"], 200)
        self.assertIn("网页不是 API", result["reason"])
        self.assertIn("/v1", result["reason"])

    def test_models_json_is_connected(self):
        body = json.dumps({"object": "list", "data": [
            {"id": "model-a", "object": "model"},
            {"id": "model-b", "object": "model"},
        ]})
        result = _probe(200, body)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["models"], ["model-a", "model-b"])
        self.assertEqual(result["status"], 200)
        self.assertIn("latency_ms", result)

    def test_models_key_and_top_level_list_shapes(self):
        result = _probe(200, json.dumps({"models": [{"name": "llama-x"}]}),
                        path="/api/tags")
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["models"], ["llama-x"])
        result = _probe(200, json.dumps([{"id": "solo"}]))
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["models"], ["solo"])

    def test_empty_catalog_is_still_a_catalog(self):
        """`{"data": []}` 是真目录（只是没型号），不该和 HTML 混为一谈；
        「没拉到型号」由目录刷新那层单独报错。"""
        result = _probe(200, json.dumps({"data": []}))
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["models"], [])

    def test_json_but_not_a_catalog_fails(self):
        result = _probe(200, json.dumps({"status": "ok", "version": "1.0"}))
        self.assertFalse(result["ok"])
        self.assertIn("不是模型目录", result["reason"])

    def test_explicit_json_error_fails(self):
        result = _probe(200, json.dumps(
            {"error": {"message": "invalid api key", "type": "auth"}}))
        self.assertFalse(result["ok"])
        self.assertIn("invalid api key", result["reason"])

    def test_plain_text_and_empty_fail(self):
        for body in ("OK", "", "   "):
            result = _probe(200, body, ctype="text/plain")
            self.assertFalse(result["ok"], repr(body))
            self.assertIn("网页不是 API", result["reason"])

    def test_http_error_still_fails(self):
        result = _probe(401, json.dumps({"error": {"message": "bad key"}}))
        self.assertFalse(result["ok"])
        self.assertEqual(result["status"], 401)


class ProbeRootPathTests(unittest.TestCase):
    """媒体类策略的探测路径是 `/`：只验「回的是不是 API」，不按目录判。"""

    def test_root_json_is_connected(self):
        result = _probe(200, json.dumps({"status": "ok"}), path="/")
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["models"], [])

    def test_root_html_is_not_connected(self):
        result = _probe(200, "<html><body>landing</body></html>",
                        ctype="text/html", path="/")
        self.assertFalse(result["ok"])
        self.assertIn("网页不是 API", result["reason"])


if __name__ == "__main__":
    unittest.main()
