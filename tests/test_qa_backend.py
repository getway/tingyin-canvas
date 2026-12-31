# -*- coding: utf-8 -*-
"""QA 后端修复批（2026-12-18）的回归用例。

覆盖：ComfyUI 流量代理口径、默认渠道回落、提交超时重试对账、/h3 服务端
重定向、ETag/404 形状、MCP 令牌掩码、画布 name 字段、文案与数值校验。
全部离线：远端 ComfyUI 一律 mock，不连真机。

运行：
  python tests/test_qa_backend.py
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
    _TEMP_ROOT = Path(tempfile.mkdtemp(prefix="qa_backend_test_"))
    os.environ["SIMPLE_HOME"] = str(_TEMP_ROOT)
    os.environ["SIMPLE_DATA_DIR"] = str(_TEMP_ROOT / "data")
    os.environ["SIMPLE_CANVAS_DIR"] = str(_TEMP_ROOT / "data" / "canvases")
    os.environ["SIMPLE_ASSET_DIR"] = str(_TEMP_ROOT / "assets")
    os.environ["SIMPLE_LOG_DIR"] = str(_TEMP_ROOT / "logs")

from app import proxy_env  # noqa: E402


class ProxyEnvTests(unittest.TestCase):
    def test_loopback_bypasses_proxy(self):
        for url in ("http://127.0.0.1:8188", "http://127.1:8188",
                    "http://localhost:8188", "http://[::1]:8188",
                    "http://0.0.0.0:8188", "ws://foo.localhost:8188"):
            self.assertFalse(proxy_env.trust_env_for(url), url)
            self.assertIsNone(proxy_env.proxy_for(
                url, {"http_proxy": "http://127.0.0.1:7890"}), url)

    def test_remote_respects_env_proxy(self):
        for url in ("https://gpu.example.com:8443", "http://192.168.1.9:8188",
                    "http://10.0.0.5:8188"):
            self.assertTrue(proxy_env.trust_env_for(url), url)
        proxy = proxy_env.proxy_for(
            "wss://gpu.example.com/ws",
            {"https_proxy": "http://127.0.0.1:7890",
             "http_proxy": "http://127.0.0.1:1111"})
        self.assertEqual(proxy.port, 7890)
        proxy = proxy_env.proxy_for(
            "ws://gpu.example.com/ws",
            {"http_proxy": "127.0.0.1:7890"})     # 无 scheme 也认
        self.assertEqual((proxy.hostname, proxy.port), ("127.0.0.1", 7890))

    def test_no_proxy_and_socks_and_empty(self):
        env = {"http_proxy": "http://127.0.0.1:7890",
               "no_proxy": "example.com,192.168.1.9:8188"}
        self.assertIsNone(proxy_env.proxy_for("http://gpu.example.com:8188", env))
        self.assertIsNone(proxy_env.proxy_for("http://192.168.1.9:8188", env))
        self.assertIsNotNone(proxy_env.proxy_for("http://192.168.1.9:9999", env))
        self.assertIsNone(proxy_env.proxy_for("http://gpu.example.com", {}))
        self.assertIsNone(proxy_env.proxy_for(
            "http://gpu.example.com", {"all_proxy": "socks5://127.0.0.1:1080"}))

    def test_comfy_client_trust_env_by_host(self):
        from app import comfy
        captured = {}

        class FakeClient:
            def __init__(self, **kw):
                captured.update(kw)

        env = {"https_proxy": "http://127.0.0.1:7890", "no_proxy": ""}
        with mock.patch.dict(os.environ, env), \
                mock.patch.object(comfy.httpx, "Client", FakeClient):
            comfy._client(target={"base": "http://127.0.0.1:8188"})
            self.assertIsNone(captured["proxy"], "回环必须直连")
            comfy._client(target={"base": "https://gpu.example.com:8443"})
            self.assertEqual(captured["proxy"], "http://127.0.0.1:7890")
            self.assertFalse(captured["trust_env"])

    def test_channels_test_url_trust_env_by_host(self):
        from app import channels
        seen = []

        class FakeResp:
            status_code = 200

        class FakeClient:
            def __init__(self, **kw):
                seen.append(kw.get("proxy"))

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def get(self, url):
                return FakeResp()

        import httpx
        env = {"https_proxy": "http://127.0.0.1:7890", "no_proxy": ""}
        with mock.patch.dict(os.environ, env), \
                mock.patch.object(httpx, "Client", FakeClient):
            channels.test_url("http://127.0.0.1:8188")
            channels.test_url("https://gpu.example.com:8443")
        self.assertEqual(seen, [None, "http://127.0.0.1:7890"])

    def test_httpx_env_proxy_mounts_only_for_remote(self):
        """真 httpx：配了 HTTP_PROXY 时远端 client 带代理挂载，回环不带。"""
        import httpx
        env = {"HTTP_PROXY": "http://127.0.0.1:7890",
               "HTTPS_PROXY": "http://127.0.0.1:7890",
               "http_proxy": "http://127.0.0.1:7890",
               "https_proxy": "http://127.0.0.1:7890",
               "ALL_PROXY": "", "all_proxy": "",
               "NO_PROXY": "localhost,[::1]", "no_proxy": "localhost,[::1]"}
        with mock.patch.dict(os.environ, env):
            remote = httpx.Client(
                base_url="https://gpu.example.com",
                **proxy_env.httpx_kwargs("https://gpu.example.com"))
            local = httpx.Client(
                base_url="http://127.0.0.1:8188",
                **proxy_env.httpx_kwargs("http://127.0.0.1:8188"))
            try:
                self.assertTrue(remote._mounts, "远端应挂上系统代理")
                self.assertFalse(local._mounts, "回环不该挂代理")
            finally:
                remote.close()
                local.close()

    def test_ws_connect_tunnel_via_proxy(self):
        """手写 WS：非回环 + 代理环境变量 → 先 CONNECT 再握手。"""
        import base64
        import hashlib
        from app import ws_client

        sent = []

        class FakeSock:
            def __init__(self):
                self._replies = []
                self.closed = False

            def sendall(self, data):
                sent.append(data)
                if data.startswith(b"CONNECT"):
                    self._replies.append(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                elif b"Sec-WebSocket-Key:" in data:
                    key = data.split(b"Sec-WebSocket-Key: ")[1].split(b"\r\n")[0]
                    accept = base64.b64encode(hashlib.sha1(
                        key + b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest())
                    self._replies.append(
                        b"HTTP/1.1 101 Switching Protocols\r\n"
                        b"Sec-WebSocket-Accept: " + accept + b"\r\n\r\n")

            def recv(self, n):
                return self._replies.pop(0) if self._replies else b""

            def close(self):
                self.closed = True

        fake = FakeSock()
        with mock.patch.dict(os.environ,
                             {"http_proxy": "http://127.0.0.1:7890"}), \
                mock.patch.object(ws_client.socket, "create_connection",
                                  return_value=fake) as dial:
            ws = ws_client.WebSocket("ws://gpu.example.com:8188/ws?clientId=x",
                                     timeout=3)
        dial.assert_called_once_with(("127.0.0.1", 7890), timeout=3)
        self.assertTrue(sent[0].startswith(b"CONNECT gpu.example.com:8188"))
        self.assertIn(b"GET /ws?clientId=x", sent[1])
        ws.close()

    def test_ws_loopback_dials_direct(self):
        from app import ws_client
        with mock.patch.dict(os.environ,
                             {"http_proxy": "http://127.0.0.1:7890"}), \
                mock.patch.object(ws_client.socket, "create_connection",
                                  side_effect=OSError("refused")) as dial:
            with self.assertRaises(OSError):
                ws_client.WebSocket("ws://127.0.0.1:8188/ws", timeout=3)
        dial.assert_called_once_with(("127.0.0.1", 8188), timeout=3)


class DefaultChannelTests(unittest.TestCase):
    """无 channel_id 跟随全局默认：表态标记是关键，漏写就全池乱派。"""

    def _create(self, payload):
        from app import channels
        reg = {"version": 2, "default": channels.LOCAL_ID,
               "default_explicit": False,
               "channels": [{"id": channels.LOCAL_ID, "name": "本机",
                             "protocol": "comfyui", "nodes": ["p:local"],
                             "builtin": True, "enabled": True, "note": ""}]}
        written = {}
        with mock.patch.object(channels, "load", return_value=reg), \
                mock.patch.object(channels, "available_keys",
                                  return_value={"p:local", "p:cloud"}), \
                mock.patch.object(channels, "_add_nodes", return_value=[]), \
                mock.patch.object(channels, "_ensure_pools"), \
                mock.patch.object(channels, "_write",
                                  side_effect=lambda r: written.update(r)), \
                mock.patch.object(channels, "_decorate", return_value=[]):
            out = channels.create(payload)
        return out, written

    def test_create_with_set_default_marks_explicit(self):
        out, written = self._create(
            {"name": "云端", "nodes": ["p:cloud"], "set_default": True})
        self.assertEqual(written["default"], out["channel"])
        self.assertTrue(written["default_explicit"],
                        "勾了设为默认必须写表态标记，否则 expand 放全池")

    def test_create_without_set_default_keeps_auto(self):
        _, written = self._create({"name": "云端", "nodes": ["p:cloud"]})
        self.assertFalse(written["default_explicit"])

    def test_channel_keys_explicit_local_default_pins_local(self):
        from app import app_exec, channels
        reg = {"default": channels.LOCAL_ID, "default_explicit": True}
        with mock.patch.object(channels, "load", return_value=reg), \
                mock.patch.object(channels, "expand",
                                  return_value=["p:local"]) as expand, \
                mock.patch.object(app_exec, "enabled_keys",
                                  return_value=["p:local", "p:cloud"]):
            self.assertEqual(app_exec.channel_keys(""), ["p:local"])
        expand.assert_called_once_with(channels.LOCAL_ID)

    def test_channel_keys_no_default_keeps_pool_wide(self):
        from app import app_exec, channels
        reg = {"default": channels.LOCAL_ID, "default_explicit": False}
        with mock.patch.object(channels, "load", return_value=reg), \
                mock.patch.object(app_exec, "enabled_keys",
                                  return_value=["p:local", "p:cloud"]):
            self.assertEqual(app_exec.channel_keys(""), [],
                             "没设默认保持原行为：空 = 执行池调度")

    def test_channel_keys_explicit_channel_wins(self):
        from app import app_exec, channels
        with mock.patch.object(channels, "expand",
                               return_value=["p:cloud"]) as expand, \
                mock.patch.object(app_exec, "_note_fallback"):
            self.assertEqual(app_exec.channel_keys("ch-x"), ["p:cloud"])
        expand.assert_called_once_with("ch-x")

    def test_tasks_submit_fills_default_channel(self):
        from app import app_exec, tasks
        with mock.patch.object(app_exec, "channel_keys",
                               return_value=["p:cloud"]) as keys:
            out = tasks._with_default_channel({"workflow_json": "{}"})
        keys.assert_called_once_with("", "")
        self.assertEqual(out["exec_targets"], ["p:cloud"])

    def test_tasks_submit_explicit_channel_and_untouched_cases(self):
        from app import app_exec, tasks
        with mock.patch.object(app_exec, "channel_keys",
                               return_value=["p:cloud"]) as keys:
            tasks._with_default_channel({"channel_id": "ch-x"})
            keys.assert_called_once_with("ch-x", "")
        # 上层已写 exec_targets（含空列表表态）/ 外部渠道：不动
        for req in ({"exec_targets": []}, {"exec_targets": ["p:a"]},
                    {"provider": "doubao"}, {"provider": "external"}):
            self.assertIs(tasks._with_default_channel(req), req)


class ComfySubmitRetryTests(unittest.TestCase):
    """提交超时：先对账认领，查清没入队才重试一次，没查清不重试。"""

    def _run(self, post_script, queue=None, history=None):
        """post_script: 每次 POST 的结果（dict=200 响应，异常实例=抛）。
        queue/history: dict=200 响应，None=连接失败。返回 (结果, POST 次数, 超时)。"""
        import httpx
        from app import comfy
        calls = {"post": 0, "timeouts": []}
        marker = {}

        class Resp:
            def __init__(self, data):
                self.status_code = 200
                self._data = data

            def json(self):
                return self._data

        class FakeClient:
            def __init__(self, timeout=None, **kw):
                calls["timeouts"].append(timeout)

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def post(self, url, json=None):
                calls["post"] += 1
                marker["id"] = (json.get("extra_data") or {}).get(
                    comfy.SUBMIT_MARKER)
                outcome = post_script[min(calls["post"] - 1,
                                           len(post_script) - 1)]
                if isinstance(outcome, Exception):
                    raise outcome
                return Resp(outcome)

            def get(self, url):
                data = queue if url == "/queue" else history
                if data is None:
                    raise httpx.ConnectError("down")
                if callable(data):
                    data = data(marker.get("id"))
                return Resp(data)

        with mock.patch.object(comfy, "_client", FakeClient), \
                mock.patch.object(comfy, "save_nodes", return_value=[]):
            try:
                return comfy.submit({"1": {}}), calls
            except Exception as exc:  # noqa: BLE001 - 测试要看异常本身
                return exc, calls

    def _timeout(self):
        import httpx
        return httpx.ReadTimeout("gateway hung")

    def test_timeout_then_found_in_queue_no_resubmit(self):
        queue = lambda m: {"queue_running": [[1, "pid-1", {}, {  # noqa: E731
            "tingyin_submit_id": m}, []]], "queue_pending": []}
        result, calls = self._run([self._timeout()], queue=queue, history={})
        self.assertEqual(result, "pid-1")
        self.assertEqual(calls["post"], 1, "已入队不许重复提交")

    def test_timeout_not_enqueued_retries_once(self):
        result, calls = self._run(
            [self._timeout(), {"prompt_id": "pid-2"}],
            queue={"queue_running": [], "queue_pending": []}, history={})
        self.assertEqual(result, "pid-2")
        self.assertEqual(calls["post"], 2)

    def test_timeout_found_in_history(self):
        history = lambda m: {"pid-3": {"prompt": [1, "pid-3", {}, {  # noqa: E731
            "tingyin_submit_id": m}, []]}}
        result, calls = self._run(
            [self._timeout()],
            queue={"queue_running": [], "queue_pending": []}, history=history)
        self.assertEqual(result, "pid-3")
        self.assertEqual(calls["post"], 1)

    def test_reconcile_unreachable_no_retry(self):
        from app import comfy
        result, calls = self._run([self._timeout()], queue=None, history=None)
        self.assertIsInstance(result, comfy.ComfyError)
        self.assertIn("没能查清", str(result))
        self.assertEqual(calls["post"], 1, "没查清绝不重试，防重复入队")

    def test_second_timeout_gives_up(self):
        from app import comfy
        result, calls = self._run(
            [self._timeout(), self._timeout()],
            queue={"queue_running": [], "queue_pending": []}, history={})
        self.assertIsInstance(result, comfy.ComfyError)
        self.assertEqual(calls["post"], 2, "只重试一次")

    def test_submit_timeout_floor_widened(self):
        result, calls = self._run([{"prompt_id": "pid-4"}])
        self.assertEqual(result, "pid-4")
        self.assertGreaterEqual(calls["timeouts"][0], 60,
                                "提交超时下限放宽到 60s（网关挂起）")

    def test_connect_phase_error_is_not_reconciled(self):
        """WinError 10048：连接都没建起来，请求没发出去，别去对账（对账也连不上）。"""
        import httpx
        from app import comfy
        conn = httpx.ConnectError("[WinError 10048] 通常每个套接字地址只允许使用一次。")
        result, calls = self._run([conn, conn], queue=None, history=None)
        self.assertIsInstance(result, comfy.ComfyError)
        self.assertEqual(calls["post"], 2, "连接失败重试一次，第二次仍失败才报")
        self.assertIn("连接未建立", str(result))
        self.assertIn("任务未提交也未入队", str(result))
        self.assertIn("10048", str(result))
        self.assertNotIn("没能查清", str(result))

    def test_connect_phase_error_then_success(self):
        import httpx
        result, calls = self._run(
            [httpx.ConnectError("[WinError 10061] 由于目标计算机积极拒绝，无法连接。"),
             {"prompt_id": "pid-5"}])
        self.assertEqual(result, "pid-5")
        self.assertEqual(calls["post"], 2, "连接阶段失败没发出去，重试安全")

    def test_read_timeout_still_reconciles(self):
        from app import comfy
        self.assertTrue(comfy._connect_phase(self._timeout()) is False,
                        "读超时可能已入队，必须走对账")


class HttpPoolTests(unittest.TestCase):
    """共享长连接池：同目标复用同一个 Client，with 退出不关，超时按次传。"""

    def setUp(self):
        from app import http_pool
        self.pool = http_pool
        self.sink = {"built": 0, "closed": 0, "timeouts": []}

    def tearDown(self):
        self.pool.close_all()

    def _patch(self):
        sink = self.sink

        class FakeClient:
            def __init__(self, **kw):
                sink["built"] += 1
                self.base_url = kw.get("base_url")
                self.kw = kw

            def request(self, method, url, **kw):
                sink["timeouts"].append(kw.get("timeout"))
                return {"method": method, "url": url}

            def close(self):
                sink["closed"] += 1

        return mock.patch.object(self.pool.httpx, "Client", FakeClient)

    def test_same_target_reuses_client_and_with_does_not_close(self):
        with self._patch():
            with self.pool.shared("http://127.0.0.1:8188", timeout=3) as c1:
                self.assertEqual(c1.base_url, "http://127.0.0.1:8188")
            with self.pool.shared("http://127.0.0.1:8188", timeout=9) as c2:
                c2.get("/queue")
            self.assertEqual(self.sink["built"], 1, "同目标只建一个连接池")
            self.assertEqual(self.sink["closed"], 0, "退出 with 不能关共享连接")
            self.assertEqual(self.sink["timeouts"], [9], "超时按调用方给的传下去")

    def test_different_headers_do_not_share(self):
        with self._patch():
            self.pool.shared("http://gpu.example:8188", headers={})
            self.pool.shared("http://gpu.example:8188",
                             headers={"Authorization": "Bearer x"})
            self.assertEqual(self.sink["built"], 2, "请求头不同不能混用连接")

    def test_close_all_closes_and_clears(self):
        with self._patch():
            self.pool.shared("http://127.0.0.1:18188")
            self.pool.close_all()
            self.assertEqual(self.sink["closed"], 1)
            self.pool.shared("http://127.0.0.1:18188")
            self.assertEqual(self.sink["built"], 2, "清空后要能重新建")

    def test_comfy_client_uses_pool(self):
        from app import comfy
        with mock.patch.object(comfy, "current_target", return_value=None), \
                mock.patch.object(comfy.channel_plugins, "resolve",
                                  return_value={"base": "http://127.0.0.1:18188",
                                                "headers": {}, "timeout": 30}):
            with self._patch():
                with comfy._client(3) as c1:
                    first = c1._client
                with comfy._client(5) as c2:
                    second = c2._client
        self.assertIs(first, second)
        self.assertEqual(self.sink["built"], 1)


class H3RedirectAndCanvasNameTests(unittest.TestCase):
    """ /h3 无 id 服务端 302（不再整页加载两遍）；建画布认 name。"""

    @classmethod
    def setUpClass(cls):
        from fastapi.testclient import TestClient
        from app.main import app
        cls.client = TestClient(app, base_url="http://127.0.0.1",
                                raise_server_exceptions=False)

    def setUp(self):
        self.client.cookies.clear()

    def setUp(self):
        self.client.cookies.clear()

    def _create(self, payload):
        res = self.client.post("/api/canvases", json=payload)
        self.assertEqual(res.status_code, 200, res.text)
        return res.json()["canvas"]

    def test_create_canvas_accepts_name_and_title_wins(self):
        by_name = self._create({"name": "用 name 建的", "kind": "h3"})
        self.assertEqual(by_name["title"], "用 name 建的")
        both = self._create({"name": "name 值", "title": "title 值",
                             "kind": "h3"})
        self.assertEqual(both["title"], "title 值")
        res = self.client.post(f"/api/canvases/{both['id']}/meta",
                               json={"name": "改名也认 name"})
        self.assertEqual(res.json()["canvas"]["title"], "改名也认 name")

    def test_h3_without_id_redirects_to_recent(self):
        older = self._create({"title": "旧的", "kind": "h3"})
        newer = self._create({"title": "新的", "kind": "h3"})
        res = self.client.get("/h3", follow_redirects=False)
        self.assertEqual(res.status_code, 302)
        self.assertEqual(res.headers["location"], f"/h3/{newer['id']}")
        self.assertNotEqual(older["id"], newer["id"])

    def test_h3_remembered_cookie_and_query_passthrough(self):
        first = self._create({"title": "上次那台", "kind": "h3"})
        self._create({"title": "更新的一台", "kind": "h3"})
        page = self.client.get(f"/h3/{first['id']}", follow_redirects=False)
        self.assertEqual(page.status_code, 200)
        self.assertIn("h3_last_canvas=" + first["id"],
                      page.headers.get("set-cookie", ""))
        res = self.client.get("/h3?model=builtin%2Fx&project=p1",
                              follow_redirects=False,
                              cookies={"h3_last_canvas": first["id"]})
        self.assertEqual(res.status_code, 302)
        self.assertEqual(res.headers["location"],
                         f"/h3/{first['id']}?model=builtin%2Fx&project=p1")

    def test_h3_legacy_id_query_redirects_to_path(self):
        canvas = self._create({"title": "旧链接", "kind": "h3"})
        res = self.client.get(f"/h3?id={canvas['id']}&project=p2",
                              follow_redirects=False)
        self.assertEqual(res.status_code, 302)
        self.assertEqual(res.headers["location"],
                         f"/h3/{canvas['id']}?project=p2")


class ETagAndNotFoundTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from fastapi.testclient import TestClient
        from app.main import app
        cls.client = TestClient(app, base_url="http://127.0.0.1",
                                raise_server_exceptions=False)

    def test_api_get_etag_304_roundtrip(self):
        first = self.client.get("/api/edition")
        self.assertEqual(first.status_code, 200)
        etag = first.headers.get("etag")
        self.assertTrue(etag, "API GET 应带 ETag")
        self.assertIn("no-cache", first.headers.get("cache-control", ""))
        second = self.client.get("/api/edition",
                                 headers={"If-None-Match": etag})
        self.assertEqual(second.status_code, 304)
        self.assertEqual(second.content, b"")
        stale = self.client.get("/api/edition",
                                headers={"If-None-Match": 'W/"stale"'})
        self.assertEqual(stale.status_code, 200)


    def test_etag_middleware_passes_streams_through(self):
        """SSE/文件流不能被 ETag 中间件攒 body：start 后立即透传。"""
        import asyncio
        from app.main import _ApiETagMiddleware
        sent = []

        async def downstream(scope, receive, send):
            await send({"type": "http.response.start", "status": 200,
                        "headers": [(b"content-type", b"text/event-stream")]})
            await send({"type": "http.response.body", "body": b"data: 1\n\n",
                        "more_body": True})
            # 流还没结束时，第一块必须已经发出去了
            assert sent and sent[-1].get("body") == b"data: 1\n\n", sent
            await send({"type": "http.response.body", "body": b""})

        async def collect(message):
            sent.append(message)

        scope = {"type": "http", "method": "GET", "path": "/api/live/stream",
                 "headers": []}
        asyncio.run(_ApiETagMiddleware(downstream)(scope, None, collect))
        self.assertEqual(sent[0]["status"], 200)

    def test_mcp_config_not_etagged(self):
        res = self.client.get("/api/mcp/config")
        self.assertEqual(res.status_code, 200)
        self.assertNotIn("etag", res.headers, "带密钥的接口不参与 ETag")

    def test_unknown_path_friendly(self):
        page = self.client.get("/no-such-page-xyz",
                               headers={"Accept": "text/html"})
        self.assertEqual(page.status_code, 404)
        self.assertIn("这个页面不存在", page.text)
        self.assertIn("/canvases", page.text)
        api = self.client.get("/api/no-such-xyz")
        self.assertEqual(api.status_code, 404)
        self.assertIn("接口不存在", api.json()["detail"])


class McpTokenMaskTests(unittest.TestCase):
    """MCP 令牌：常规响应全掩码，完整配置只走显式 reveal。"""

    @classmethod
    def setUpClass(cls):
        from fastapi.testclient import TestClient
        from app.main import app
        cls.client = TestClient(app, base_url="http://127.0.0.1",
                                raise_server_exceptions=False)

    def test_config_masked_reveal_plain(self):
        cfg = self.client.get("/api/mcp/config").json()
        revealed = self.client.post("/api/mcp/reveal", json={})
        self.assertEqual(revealed.status_code, 200)
        self.assertEqual(revealed.headers.get("cache-control"), "no-store")
        token = revealed.json()["token"]
        self.assertTrue(token.startswith("mcp-"))
        self.assertNotIn(token, cfg["snippet"])
        self.assertNotIn(token, cfg["url_with_token"])
        self.assertNotIn(token, cfg["token"])
        self.assertIn("•", cfg["snippet"])
        self.assertTrue(cfg["token"].endswith(token[-4:]),
                        "掩码保留末四位供辨认")
        self.assertIn(token, revealed.json()["snippet"])
        # POST config 改完重画用的响应同样不带明文
        cfg2 = self.client.post("/api/mcp/config",
                                json={"read_only": False}).json()
        self.assertNotIn(token, cfg2["snippet"])


class WordingAndNumericTests(unittest.TestCase):
    def test_banner_generation_wording(self):
        text = (ROOT / "serve.py").read_text(encoding="utf-8")
        self.assertNotIn("不含（本版本只有画布与画布管理）", text)
        self.assertIn("已包含（本地 ComfyUI / 云端 GPU / 模型接入厂商）", text)

    def test_budget_error_has_no_internal_field_name(self):
        from app import xgy_store
        with self.assertRaises(ValueError) as ctx:
            xgy_store.update_config({"budget_cny": 1000001})
        msg = str(ctx.exception)
        self.assertIn("预算", msg)
        self.assertNotIn("budget_cny", msg)

    def test_int_param_not_silently_rounded(self):
        from app.workflow_vars import SpecError, coerce
        defn = {"type": "int", "label": "时长（秒）", "min": 1, "max": 30}
        self.assertEqual(coerce(defn, 6), 6)
        self.assertEqual(coerce(defn, 6.0), 6)
        with self.assertRaises(SpecError) as ctx:
            coerce(defn, 5.9)
        self.assertIn("需要整数", str(ctx.exception))


if __name__ == "__main__":
    unittest.main(verbosity=2)
