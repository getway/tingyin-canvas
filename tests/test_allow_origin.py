# -*- coding: utf-8 -*-
"""CORS / 跨站写闸的白名单匹配（`app/config.py` 的 ALLOW_ORIGINS 通配条目）。

这组用例只防一类事故：**域名一换，写请求全 403**。

容器 / 沙箱的公网域名常带随机前缀（`<实例>-3200.container.example.com`），
换一次就是一个新源。只认精确条目的话，每次换域名都要改 `.env` + 重启，而且
漏改的表现是「页面能打开、点保存 403」——最难当场看出原因的那种。

所以白名单支持 `*` 通配，但必须**只通配一段主机标签**：
`https://*.container.example.com` 命中 `ab12-3200.container.example.com`，
不能命中 `evil.com`，也不能命中 `x.container.example.com.evil.com`（否则等于
把白名单改成了任意源，比不配还危险）。

判定只有一处（`config.origin_allowed` + `config.ALLOW_ORIGIN_GLOB`），
跨站写闸与 CORSMiddleware 都读它，避免「预检放行、写请求 403」的两套口径。
"""
from __future__ import annotations

import unittest
from unittest import mock

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.testclient import TestClient
from starlette.requests import Request

from app import config, main

WILD = "https://*.container.example.com"


class AllowOriginMatchTest(unittest.TestCase):
    def setUp(self) -> None:
        self._p = [
            mock.patch.object(config, "ALLOW_ORIGINS", [WILD, "http://127.0.0.1:3200"]),
            mock.patch.object(config, "ALLOW_ORIGINS_EXACT", ["http://127.0.0.1:3200"]),
            mock.patch.object(config, "ALLOW_ORIGIN_GLOB", config._origin_glob(WILD)),
        ]
        for p in self._p:
            p.start()

    def tearDown(self) -> None:
        for p in self._p:
            p.stop()

    def test_exact_entry_still_works(self) -> None:
        self.assertTrue(config.origin_allowed("http://127.0.0.1:3200"))
        self.assertTrue(config.origin_allowed("http://127.0.0.1:3200/"))   # 尾斜杠归一
        self.assertFalse(config.origin_allowed("http://127.0.0.1:3299"))

    def test_wildcard_matches_generated_subdomain(self) -> None:
        self.assertTrue(config.origin_allowed("https://zzzy6fwv22ch6ymc-3200.container.example.com"))
        self.assertTrue(config.origin_allowed("https://a1.container.example.com"))

    def test_wildcard_is_one_label_only(self) -> None:
        """`*` 不跨点：二级子域不算，否则等于整段后缀都能配。"""
        self.assertFalse(config.origin_allowed("https://a.b.container.example.com"))

    def test_wildcard_cannot_be_used_as_suffix_attack(self) -> None:
        """把白名单域名当自己的子域 — 这是通配最容易写错的一处。"""
        self.assertFalse(config.origin_allowed("https://x.container.example.com.evil.com"))
        self.assertFalse(config.origin_allowed("https://evil.com"))

    def test_wildcard_scheme_is_strict(self) -> None:
        self.assertFalse(config.origin_allowed("http://a1.container.example.com"))

    def test_wildcard_allows_explicit_port(self) -> None:
        """条目没写端口时显式端口也认（浏览器只在非默认端口才写端口）。"""
        self.assertTrue(config.origin_allowed("https://a1.container.example.com:8443"))

    def test_empty_and_garbage_are_rejected(self) -> None:
        for bad in ("", "   ", "null", "file:///tmp/x"):
            self.assertFalse(config.origin_allowed(bad), bad)

    def test_no_wildcard_means_no_regex(self) -> None:
        with mock.patch.object(config, "ALLOW_ORIGIN_GLOB", ""):
            self.assertEqual(config.allowed_origin_regex(), "")
            self.assertTrue(config.origin_allowed("http://127.0.0.1:3200"))
            self.assertFalse(config.origin_allowed("https://a1.container.example.com"))

    def test_regex_is_anchored(self) -> None:
        rx = config.allowed_origin_regex()
        self.assertTrue(rx.startswith("^") and rx.endswith("$"), rx)


class OriginGateAndCorsTest(unittest.TestCase):
    """跨站写闸（`main._origin_allowed`）与 CORSMiddleware 都认同一条通配。"""

    def setUp(self) -> None:
        self._p = [
            mock.patch.object(config, "ALLOW_ORIGINS", [WILD]),
            mock.patch.object(config, "ALLOW_ORIGINS_EXACT", []),
            mock.patch.object(config, "ALLOW_ORIGIN_GLOB", config._origin_glob(WILD)),
        ]
        for p in self._p:
            p.start()

    def tearDown(self) -> None:
        for p in self._p:
            p.stop()

    @staticmethod
    def _req(method: str, origin: str = "", referer: str = "",
             host: str = "a1.container.example.com") -> Request:
        headers = [(b"host", host.encode())]
        if origin:
            headers.append((b"origin", origin.encode()))
        if referer:
            headers.append((b"referer", referer.encode()))
        return Request({
            "type": "http", "method": method, "path": "/api/x", "headers": headers,
            "scheme": "https", "server": (host, 443), "client": ("10.60.14.1", 1234),
            "query_string": b"", "root_path": "",
        })

    def test_post_from_wildcard_origin_is_allowed(self) -> None:
        self.assertTrue(main._origin_allowed(self._req(
            "POST", origin="https://a1.container.example.com")))

    def test_post_from_stranger_still_blocked(self) -> None:
        self.assertFalse(main._origin_allowed(self._req(
            "POST", origin="https://evil.example.com")))

    def test_referer_fallback_uses_same_rule(self) -> None:
        self.assertTrue(main._origin_allowed(self._req(
            "POST", referer="https://a1.container.example.com/static/h3.html")))
        self.assertFalse(main._origin_allowed(self._req(
            "POST", referer="https://evil.example.com/static/h3.html")))

    def test_cors_preflight_echoes_wildcard_origin(self) -> None:
        app = FastAPI()
        app.add_middleware(
            CORSMiddleware,
            allow_origins=config.ALLOW_ORIGINS_EXACT,
            allow_origin_regex=config.allowed_origin_regex() or None,
            allow_credentials=False,
            allow_methods=["*"],
            allow_headers=["*"],
        )

        @app.post("/api/x")
        def _x() -> dict:
            return {"ok": True}

        client = TestClient(app)
        origin = "https://a1.container.example.com"
        resp = client.options("/api/x", headers={
            "Origin": origin,
            "Access-Control-Request-Method": "POST",
        })
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertEqual(resp.headers.get("access-control-allow-origin"), origin)

        resp = client.post("/api/x", headers={"Origin": origin})
        self.assertEqual(resp.headers.get("access-control-allow-origin"), origin,
                         "预检放行但实际请求不回 CORS 头 = 浏览器照样读不到")

        resp = client.post("/api/x", headers={"Origin": "https://evil.example.com"})
        self.assertIsNone(resp.headers.get("access-control-allow-origin"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
