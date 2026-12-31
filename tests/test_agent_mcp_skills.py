# -*- coding: utf-8 -*-
"""助手补短板（2026-12-25）：MCP 客户端 / 技能检索 / MCP resources·prompts。

运行：python tests/test_agent_mcp_skills.py（不联网，外部 MCP 用 mock _rpc）
"""
from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
_TMP = Path(tempfile.mkdtemp(prefix="mcp_skills_test_"))
unittest.addModuleCleanup(shutil.rmtree, _TMP, True)
os.environ["SIMPLE_HOME"] = ""
os.environ["SIMPLE_DATA_DIR"] = str(_TMP / "data")

from app import agent_server_tools as ast  # noqa: E402
from app import mcp_client, mcp_server, skill_packs  # noqa: E402


def _write_clients(rows):
    path = mcp_client.config_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"servers": rows}), encoding="utf-8")
    mcp_client.reset_for_test()


def _fake_rpc(server, method, params, session=""):
    if method == "initialize":
        return {"protocolVersion": "2025-03-26"}, "sess-1"
    if method == "tools/list":
        return {"tools": [
            {"name": "search.web", "description": "联网搜索",
             "inputSchema": {"type": "object", "properties": {}},
             "annotations": {"readOnlyHint": True}},
            {"name": "file_write", "description": "写文件",
             "inputSchema": {"type": "object", "properties": {}}},
            {"name": "denied_tool", "description": "被禁",
             "inputSchema": {"type": "object", "properties": {}}},
        ]}, "sess-1"
    if method == "tools/call":
        return {"content": [{"type": "text", "text": '{"hits": 2}'}],
                "isError": False}, "sess-1"
    raise AssertionError(method)


class McpClientTests(unittest.TestCase):
    def tearDown(self):
        _write_clients([])

    def test_no_config_no_tools(self):
        _write_clients([])
        self.assertEqual(mcp_client.tool_rows(), [])
        names = ast.names(write_allowed=True)
        self.assertIn("skill_search", names)
        self.assertFalse(any(n.startswith("mcp__") for n in names))

    def test_discovery_namespacing_and_write_classification(self):
        _write_clients([{"id": "ext", "url": "http://127.0.0.1:9999/mcp",
                         "deny_tools": ["denied_tool"],
                         "token": "plaintext-must-be-ignored"}])
        with mock.patch.object(mcp_client, "_rpc", _fake_rpc):
            rows = {r["public"]: r for r in mcp_client.tool_rows()}
            self.assertEqual(set(rows), {"mcp__ext__search_web", "mcp__ext__file_write"})
            self.assertFalse(rows["mcp__ext__search_web"]["write"])   # 自报只读
            self.assertTrue(rows["mcp__ext__file_write"]["write"])    # 没报=写
            # 没开写权限：写工具不下发，只读在
            names = ast.names(write_allowed=False)
            self.assertIn("mcp__ext__search_web", names)
            self.assertNotIn("mcp__ext__file_write", names)
            self.assertTrue(ast.is_write("mcp__ext__file_write"))
            self.assertFalse(ast.is_write("mcp__ext__search_web"))
            # 执行：写工具无权限被拒；只读可调且结果解析
            denied = ast.execute("mcp__ext__file_write", {}, write_allowed=False)
            self.assertFalse(denied["ok"])
            got = ast.execute("mcp__ext__search_web", {"q": "x"}, write_allowed=False)
            self.assertTrue(got["ok"])
            self.assertEqual(got["data"], {"hits": 2})

    def test_bad_entries_skipped(self):
        _write_clients([{"id": "bad id!", "url": "http://x/mcp"},
                        {"id": "ftp", "url": "ftp://x/mcp"},
                        {"id": "off", "url": "http://x/mcp", "enabled": False}])
        self.assertEqual(mcp_client.load_servers(), [])


def _install_demo_pack():
    src = _TMP / "src"
    for name, desc in (("short-drama", "短剧分镜与对白拆条"),
                       ("poster", "海报排版与字体")):
        d = src / name
        d.mkdir(parents=True, exist_ok=True)
        (d / "SKILL.md").write_text(
            "---\nname: %s\ndescription: %s\n---\n\n正文" % (name, desc),
            encoding="utf-8")
    skill_packs.install_from_dir(str(src), "demo-pack", replace=True)


class SkillSearchTests(unittest.TestCase):
    def test_search_ranks_by_intent(self):
        _install_demo_pack()
        hits = skill_packs.search("短剧分镜")
        self.assertTrue(hits)
        self.assertEqual(hits[0]["name"], "short-drama")
        out = ast.execute("skill_search", {"query": "短剧"}, write_allowed=False)
        self.assertTrue(out["ok"])
        self.assertTrue(out["data"]["packs"])

    def test_skill_files_and_read_run_server_side_without_canvas(self):
        """原生模式下 skill_files / skill_read 在服务端直接执行并回喂，非画布页也能读到原文。"""
        import asyncio
        import httpx
        from app.agent_providers import openai_http

        _install_demo_pack()
        payloads = []
        responses = [
            httpx.Response(200, headers={"content-type": "text/event-stream"}, content=(
                'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function",'
                '"function":{"name":"skill_files","arguments":"{\\"pack\\":\\"demo-pack\\"}"}}]}}]}\n\n'
                'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n'
                'data: [DONE]\n\n').encode("utf-8")),
            httpx.Response(200, headers={"content-type": "text/event-stream"}, content=(
                'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c2","type":"function",'
                '"function":{"name":"skill_read","arguments":"{\\"pack\\":\\"demo-pack\\",'
                '\\"path\\":\\"short-drama/SKILL.md\\"}"}}]}}]}\n\n'
                'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n'
                'data: [DONE]\n\n').encode("utf-8")),
            httpx.Response(200, headers={"content-type": "text/event-stream"}, content=(
                'data: {"choices":[{"delta":{"content":"已读完短剧分镜规范"}}]}\n\n'
                'data: [DONE]\n\n').encode("utf-8")),
        ]

        def handler(request: httpx.Request) -> httpx.Response:
            payloads.append(json.loads(request.content.decode("utf-8")))
            return responses.pop(0)

        real = httpx.AsyncClient
        transport = httpx.MockTransport(handler)

        def factory(*args, **kwargs):
            kwargs.pop("trust_env", None)
            return real(*args, transport=transport, **kwargs)

        ag = {"id": "a1", "base_url": "https://example.test/v1", "_key": "sk-test",
              "models": ["m1"], "capabilities": {"read": True, "write": True}}

        async def collect():
            chunks = []
            async for chunk in openai_http.chat_stream(ag, "读一下短剧分镜规范", [], "", "",
                                                       canvas_id=""):
                chunks.append(chunk)
            return "".join(chunks)

        with mock.patch.object(openai_http.httpx, "AsyncClient", factory):
            text = asyncio.run(collect())
        self.assertIn("已读完短剧分镜规范", text)
        self.assertNotIn("没有 skill_read", text)
        tool_msgs = [m["content"] for m in payloads[-1]["messages"] if m.get("role") == "tool"]
        self.assertEqual(len(tool_msgs), 2)
        self.assertIn("short-drama/SKILL.md", tool_msgs[0])
        self.assertIn("正文", tool_msgs[1])


class McpServerSkillsTests(unittest.TestCase):
    def test_resources_and_prompts(self):
        _install_demo_pack()
        res = mcp_server.handle({"jsonrpc": "2.0", "id": 1, "method": "resources/list"})
        uris = [r["uri"] for r in res["result"]["resources"]]
        self.assertTrue(any(u.startswith("skill://demo-pack/") for u in uris), uris)
        uri = next(u for u in uris if "short-drama" in u)
        got = mcp_server.handle({"jsonrpc": "2.0", "id": 2, "method": "resources/read",
                                 "params": {"uri": uri}})
        self.assertIn("正文", got["result"]["contents"][0]["text"])
        prompts = mcp_server.handle({"jsonrpc": "2.0", "id": 3, "method": "prompts/list"})
        self.assertIsInstance(prompts["result"]["prompts"], list)
        init = mcp_server.handle({"jsonrpc": "2.0", "id": 4, "method": "initialize",
                                  "params": {"protocolVersion": "2025-03-26"}})
        caps = init["result"]["capabilities"]
        self.assertIn("resources", caps)
        self.assertIn("prompts", caps)


if __name__ == "__main__":
    unittest.main(verbosity=2)
