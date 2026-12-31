# -*- coding: utf-8 -*-
"""统一 ComfyUI 端点 + 内嵌代理：分类/改写/凭据注入/剥框架头。

运行：python tests/test_comfy_embed_endpoints.py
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
if not os.environ.get("SIMPLE_DATA_DIR"):
    _tmp = Path(tempfile.mkdtemp(prefix="comfy_embed_test_"))
    os.environ["SIMPLE_HOME"] = ""
    os.environ["SIMPLE_DATA_DIR"] = str(_tmp / "data")
    os.environ["SIMPLE_CANVAS_DIR"] = str(_tmp / "data" / "canvases")
    os.environ["SIMPLE_ASSET_DIR"] = str(_tmp / "assets")
    os.environ["SIMPLE_LOG_DIR"] = str(_tmp / "logs")

from app import comfy_endpoints, routes_comfy_embed  # noqa: E402


class ClassifyTests(unittest.TestCase):
    def test_sources(self):
        self.assertEqual(comfy_endpoints.classify("http://127.0.0.1:8188"),
                         "local")
        self.assertEqual(comfy_endpoints.classify("https://comfy.example.top"),
                         "remote")
        self.assertEqual(comfy_endpoints.classify(
            "https://abc-8188.container.x-gpu.com"), "xiangongyun")
        self.assertEqual(comfy_endpoints.classify(
            "https://x.top", ["仙宫云 GPU"]), "xiangongyun")
        self.assertEqual(comfy_endpoints.classify(
            "https://abc.swiftlink54.lightcc.cloud"), "lightcc")
        self.assertEqual(comfy_endpoints.classify(
            "https://x.top", ["LightCC GPU"]), "lightcc")

    def test_embed_url_quotes_key(self):
        self.assertEqual(comfy_endpoints.embed_url("pid:ep1"),
                         "/comfy-embed/pid%3Aep1/")

    def test_workflow_model_refs(self):
        wf = {"1": {"class_type": "UNETLoader",
                    "inputs": {"unet_name": "Krea2\\krea2_turbo.safetensors"}},
              "2": {"inputs": {"text": "hello", "seed": 1,
                               "ckpt": "a/b/model.ckpt"}}}
        self.assertEqual(comfy_endpoints.workflow_model_refs(wf),
                         ["krea2_turbo.safetensors", "model.ckpt"])


class RewriteTests(unittest.TestCase):
    def test_html_shim_and_static_rewrite(self):
        html = ('<html><head><script src="/assets/index.js"></script></head>'
                '<body></body></html>')
        out = routes_comfy_embed._rewrite_text(html, "pid:ep1", True)
        self.assertIn("/comfy-embed/pid%3Aep1/assets/index.js", out)
        self.assertIn("window.fetch", out)
        self.assertIn("WebSocket", out)

    def test_js_import_rewrite(self):
        js = 'import("/extensions/foo.js");fetch("/api/queue")'
        out = routes_comfy_embed._rewrite_text(js, "pid:ep1", False)
        self.assertIn("/comfy-embed/pid%3Aep1/extensions/foo.js", out)
        self.assertIn("/comfy-embed/pid%3Aep1/api/queue", out)


class ProxyTests(unittest.TestCase):
    def test_proxy_injects_auth_and_strips_frame_headers(self):
        import httpx
        from fastapi import FastAPI
        from fastapi.testclient import TestClient

        seen = {}

        def handler(request):
            seen["auth"] = request.headers.get("authorization")
            seen["url"] = str(request.url)
            return httpx.Response(
                200, content="<html><head></head><body>comfy</body></html>",
                headers={"content-type": "text/html",
                         "x-frame-options": "DENY",
                         "content-security-policy": "frame-ancestors 'none'"})

        app = FastAPI()
        app.include_router(routes_comfy_embed.router)
        target = {"base": "https://comfy.example.top",
                  "headers": {"Authorization": "Basic dGVzdA=="}}
        fake = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        with mock.patch.object(comfy_endpoints, "target_for_key",
                               return_value=target), \
                mock.patch.object(routes_comfy_embed, "_shared_client",
                                  return_value=fake):
            resp = TestClient(app).get("/comfy-embed/pid%3Aep1/")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(seen["auth"], "Basic dGVzdA==")
        self.assertNotIn("x-frame-options", resp.headers)
        self.assertNotIn("content-security-policy", resp.headers)
        self.assertIn("window.fetch", resp.text)
        self.assertNotIn("dGVzdA==", resp.text)  # 凭据不进前端

    def test_proxy_unknown_endpoint_404(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        app = FastAPI()
        app.include_router(routes_comfy_embed.router)
        with mock.patch.object(comfy_endpoints, "target_for_key",
                               return_value=None):
            resp = TestClient(app).get("/comfy-embed/nope%3Ax/")
        self.assertEqual(resp.status_code, 404)


if __name__ == "__main__":
    unittest.main(verbosity=2)
