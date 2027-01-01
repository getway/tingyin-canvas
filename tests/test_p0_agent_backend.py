# -*- coding: utf-8 -*-
"""P0-4/P0-5 助手后端：probe 同形状、temperature 三态、tools 降级可见、
指令二选一、关键工具 schema。全部离线：httpx MockTransport 假上游。"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

os.environ.setdefault("SIMPLE_HOME", tempfile.mkdtemp(prefix="p0-agent-"))
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import httpx  # noqa: E402

from app import agent_canvas_tools as canvas_tools  # noqa: E402
from app import agent_store  # noqa: E402
from app.agent_providers import openai_http  # noqa: E402


def sse(*chunks: str) -> httpx.Response:
    lines = []
    for chunk in chunks:
        lines.append("data: " + json.dumps(
            {"choices": [{"delta": {"content": chunk}}]}, ensure_ascii=False))
    lines.append("data: [DONE]")
    return httpx.Response(200, text="\n".join(lines) + "\n",
                          headers={"Content-Type": "text/event-stream"})


def tool_call_sse(name: str, args: dict) -> httpx.Response:
    delta = {"tool_calls": [{"index": 0, "id": "call_1", "type": "function",
                             "function": {"name": name,
                                          "arguments": json.dumps(args)}}]}
    body = "data: " + json.dumps({"choices": [{"delta": delta}]}) + "\ndata: [DONE]\n"
    return httpx.Response(200, text=body,
                          headers={"Content-Type": "text/event-stream"})


def err(status: int, message: str) -> httpx.Response:
    return httpx.Response(status, json={"error": {"message": message}})


class FakeUpstream:
    """记录每个请求体，按队列回假响应；队列空了就回一句正常流式。"""

    def __init__(self, responses: list[httpx.Response]):
        self.responses = list(responses)
        self.payloads: list[dict] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.payloads.append(json.loads(request.content.decode("utf-8")))
        if self.responses:
            return self.responses.pop(0)
        return sse("正常")

    def patch(self):
        real = httpx.AsyncClient
        transport = httpx.MockTransport(self.handler)

        def factory(*args, **kwargs):
            kwargs.pop("trust_env", None)
            return real(*args, transport=transport, **kwargs)

        return mock.patch.object(openai_http.httpx, "AsyncClient", factory)


def agent(**over) -> dict:
    base = {"id": "a1", "base_url": "https://example.test/v1", "_key": "sk-test",
            "models": ["m1"], "capabilities": {"read": True, "write": True}}
    base.update(over)
    return base


def run_chat(up: FakeUpstream, ag: dict, context: str = "") -> str:
    async def collect():
        out = []
        async for chunk in openai_http.chat_stream(ag, "你好", [], "", context):
            out.append(chunk)
        return "".join(out)

    with up.patch():
        return asyncio.run(collect())


def run_probe(up: FakeUpstream, ag: dict) -> dict:
    with up.patch():
        return asyncio.run(openai_http.probe(ag))


class TemperatureTests(unittest.TestCase):
    def test_zero_sent_none_omitted_unset_defaults(self):
        for over, expect in (({"temperature": 0}, 0.0),
                             ({"temperature": None}, None),
                             ({}, 0.7)):
            up = FakeUpstream([sse("好")])
            run_chat(up, agent(**over))
            payload = up.payloads[0]
            if expect is None:
                self.assertNotIn("temperature", payload)
            else:
                self.assertEqual(payload["temperature"], expect)

    def test_sanitize_preserves_zero_and_none(self):
        self.assertEqual(agent_store.sanitize({"temperature": 0})["temperature"], 0.0)
        self.assertIsNone(agent_store.sanitize({"temperature": None})["temperature"])
        self.assertIsNone(agent_store.sanitize({"temperature": ""})["temperature"])
        self.assertEqual(agent_store.sanitize({})["temperature"], 0.7)
        self.assertIsNone(agent_store.sanitize({}, {"temperature": None})["temperature"])


class ProbeTests(unittest.TestCase):
    def test_probe_same_shape_stream_temp_tools(self):
        up = FakeUpstream([sse("正常")])
        out = run_probe(up, agent(temperature=0))
        self.assertTrue(out["ok"], out)
        self.assertEqual(out["stages"], {"connect": True, "stream": True, "tools": True})
        payload = up.payloads[0]
        self.assertIs(payload["stream"], True)
        self.assertEqual(payload["temperature"], 0.0)
        self.assertEqual(payload["tools"][0]["function"]["name"], "probe_ping")

    def test_probe_unset_temperature_not_sent(self):
        up = FakeUpstream([sse("正常")])
        self.assertTrue(run_probe(up, agent())["ok"])
        self.assertNotIn("temperature", up.payloads[0])

    def test_probe_empty_reply_fails(self):
        up = FakeUpstream([sse("", "  ")])
        out = run_probe(up, agent())
        self.assertFalse(out["ok"])
        self.assertFalse(out["stages"]["stream"])
        self.assertIn("空回复", out["reason"])

    def test_probe_html_and_nonstream_json_fail(self):
        for body in ("<html><body>首页</body></html>",
                     json.dumps({"choices": [{"message": {"content": "正常"}}]})):
            up = FakeUpstream([httpx.Response(200, text=body)])
            out = run_probe(up, agent())
            self.assertFalse(out["ok"], body)
            self.assertIn("不是流式", out["reason"])
            self.assertTrue(out["stages"]["connect"])
            self.assertFalse(out["stages"]["stream"])

    def test_probe_tools_rejected_is_warning_not_failure(self):
        up = FakeUpstream([err(422, "tools is not supported"), sse("正常")])
        out = run_probe(up, agent())
        self.assertTrue(out["ok"], out)
        self.assertFalse(out["stages"]["tools"])
        self.assertTrue(out["stages"]["stream"])
        self.assertIn("降级", out["warning"])
        self.assertNotIn("tools", up.payloads[1])

    def test_probe_temperature_error_fails_without_retry(self):
        up = FakeUpstream([err(400, "temperature only supports 1")])
        out = run_probe(up, agent(temperature=0))
        self.assertFalse(out["ok"])
        self.assertIn("temperature", out["reason"])
        self.assertEqual(len(up.payloads), 1, "温度错误不该剥 tools 重测")


class ToolsDegradeTests(unittest.TestCase):
    def test_422_degrades_with_notice_and_fence_doc(self):
        from app import routes_agent
        ctx = routes_agent._with_tool_protocol("画布概览", "c1", agent())
        self.assertIn("node_create", ctx)
        up = FakeUpstream([err(422, "function calling not supported"), sse("好的")])
        text = run_chat(up, agent(), ctx)
        self.assertIn('"type": "notice"', text)
        self.assertIn("降级为文本协议", text)
        self.assertIn("好的", text)
        self.assertEqual(len(up.payloads), 2)
        self.assertIn("tools", up.payloads[0])
        self.assertNotIn("tools", up.payloads[1])
        system2 = up.payloads[1]["messages"][0]["content"]
        self.assertIn("【画布工具协议】", system2)
        self.assertNotIn("【画布工具】下面", system2)

    def test_wire_tool_names_have_no_dots(self):
        up = FakeUpstream([sse("好")])
        run_chat(up, agent())
        names = [t["function"]["name"] for t in up.payloads[0]["tools"]]
        self.assertTrue(names)
        self.assertFalse([n for n in names if "." in n], names)
        self.assertIn("node_create", names)
        self.assertIn("ui_ask", names)

    def test_temperature_400_does_not_degrade(self):
        up = FakeUpstream([err(400, "invalid temperature: only 1 is allowed")])
        with self.assertRaises(openai_http.ProviderError) as caught:
            run_chat(up, agent(temperature=0))
        self.assertIn("temperature", str(caught.exception))
        self.assertEqual(len(up.payloads), 1)

    def test_context_400_does_not_degrade_to_fence(self):
        up = FakeUpstream([err(400, "maximum context length exceeded"), sse("好")])
        text = run_chat(up, agent())
        self.assertNotIn('"type": "notice"', text)
        self.assertIn("tools", up.payloads[1])

    def test_degrade_on_later_round(self):
        """第二轮才拒 tools 也要降级（旧逻辑只认第一轮）。"""
        up = FakeUpstream([
            tool_call_sse("listening_status", {}),
            err(404, "tools not found"),
            sse("结论"),
        ])
        fake_result = {"ok": True, "summary": "正常", "data": {"comfy_online": True}}
        with mock.patch.object(openai_http.server_tools, "execute",
                               return_value=fake_result):
            text = run_chat(up, agent())
        self.assertIn('"type": "notice"', text)
        self.assertIn("结论", text)
        self.assertEqual(len(up.payloads), 3)
        self.assertNotIn("tools", up.payloads[2])
        roles = [m["role"] for m in up.payloads[2]["messages"]]
        self.assertIn("tool", roles)

    def test_ui_ask_wire_call_becomes_ask_event(self):
        args = {"title": "确认", "groups": [
            {"key": "ratio", "label": "画幅", "multi": False,
             "options": [{"value": "16:9", "label": "16:9", "checked": True}]}]}
        up = FakeUpstream([tool_call_sse("ui_ask", args)])
        text = run_chat(up, agent())
        self.assertIn('"type": "ask"', text)
        self.assertIn("16:9", text)

    def test_canvas_wire_call_maps_back_to_dotted_step(self):
        up = FakeUpstream([tool_call_sse("node_create", {"node_type": "image"})])
        text = run_chat(up, agent())
        self.assertIn('"tool": "node.create"', text)

    def test_every_dotted_tool_roundtrips_underscore_alias(self):
        """下发时 _wire_tools 把点号换下划线，回包必须百分百映回原协议名（含 skill_read/canvas_create）。"""
        from app import agent_protocol as proto
        for name in proto.TOOL_ARGS:
            if "." not in name:
                continue
            wired = name.replace(".", "_")
            self.assertEqual(proto.normalize_tool_name(wired), name,
                             f"{wired} 未映射回 {name}")

    def test_non_canvas_page_filters_dom_tools_and_keeps_canvas_create(self):
        """非画布页（如 /studio，canvas_id=''）不下发依赖画布 DOM 的节点工具，只留通用工具与 canvas_create。"""
        async def collect(cid):
            out = []
            async for chunk in openai_http.chat_stream(agent(), "按剧本成片来", [], "", "",
                                                       canvas_id=cid):
                out.append(chunk)
            return "".join(out)

        for cid in ("", "__global__"):
            up = FakeUpstream([tool_call_sse("canvas_create", {"title": "风陵渡口"})])
            with up.patch():
                text = asyncio.run(collect(cid))
            sent_names = {r["function"]["name"] for r in up.payloads[0].get("tools") or []}
            for must in ("canvas_create", "ui_ask", "skill_files", "skill_read",
                         "h3_lint", "skill_search", "listening_status"):
                self.assertIn(must, sent_names, f"canvas_id={cid!r} 缺 {must}")
            for banned in ("canvas_stats", "node_list", "node_get", "node_create",
                           "flow_batch", "node_generate_many"):
                self.assertNotIn(banned, sent_names, f"canvas_id={cid!r} 不应下发 {banned}")
            sys_msg = up.payloads[0]["messages"][0]["content"]
            self.assertIn("canvas_create", sys_msg)
            self.assertIn('"tool": "canvas.create"', text)

    def test_global_agent_ask_and_non_canvas_guards(self):
        """前端契约锁：确认卡提交落入历史、同轮未确认不自动续跑、非画布页支持 skill/canvas.create 交接。"""
        js = (ROOT / "static/js/global-agent.js").read_text(encoding="utf-8")
        for token in (
            "if (msg.ask && !msg.ask.done)",
            "askTraceText",
            "ask: row.ask || null",
            "handoffToCanvas(",
            "if (name === 'skill.read')",
            "if (name === 'skill.files')",
            "if (name === 'canvas.create')",
        ):
            self.assertIn(token, js, f"global-agent.js 缺 {token}")
        submit_block = js[js.index("function submitAsk("):js.index("function msgHtml(")]
        self.assertIn("state.messages.push(", submit_block,
                      "submitAsk 必须把【已确认的选择】写入 state.messages，否则下一轮历史丢失")
        self.assertIn("persistMessages()", submit_block)


class InstructionTests(unittest.TestCase):
    def test_routes_pick_native_or_fence_by_kind(self):
        from app import routes_agent
        native = routes_agent._with_tool_protocol("", "c1", agent(type="openai-http"))
        self.assertIn("函数调用", native)
        self.assertNotIn("若已作为函数", native)
        fence = routes_agent._with_tool_protocol("", "c1", agent(type="cli-agent"))
        self.assertIn("```agent-tool", fence)
        self.assertNotIn("ui_ask", fence)
        off = routes_agent._with_tool_protocol(
            "", "c1", agent(type="openai-http", native_tools=False))
        self.assertIn("```agent-tool", off)

    def test_default_prompt_has_no_fence_instruction(self):
        prompt = agent_store.DEFAULT_SYSTEM_PROMPT
        self.assertNotIn("```agent-tool", prompt)
        flow = canvas_tools.schema_of("flow.batch")["properties"]
        for key in ("reference_ids", "auto_run", "stages"):
            self.assertIn(key, flow)


class SchemaTests(unittest.TestCase):
    def test_key_tool_schemas(self):
        flow = canvas_tools.schema_of("flow.batch")["properties"]
        shots = flow["shots"]
        self.assertEqual(shots["items"]["required"], ["prompt"])
        self.assertIn("aspectRatio", shots["items"]["properties"])
        self.assertEqual(flow["stages"]["items"]["enum"], ["image", "video"])
        self.assertIn("description", flow["auto_run"])

        params = canvas_tools.schema_of("node.set_params")["properties"]["params"]
        for key in ("model", "aspectRatio", "duration", "seed"):
            self.assertIn(key, params["properties"])
            self.assertIn("description", params["properties"][key])

        create = canvas_tools.schema_of("node.create")["properties"]
        self.assertEqual(create["node_type"]["enum"],
                         ["prompt", "image", "video", "audio", "asset"])
        self.assertIn("items", create["nodes"])
        self.assertIn("items", create["materials"])

        groups = canvas_tools.schema_of("ui.ask")["properties"]["groups"]
        group = groups["items"]
        self.assertIn("options", group["properties"])
        option = group["properties"]["options"]["items"]
        for key in ("value", "label", "desc", "checked"):
            self.assertIn(key, option["properties"])

    def test_every_offered_param_has_description(self):
        rows = canvas_tools.available(agent())
        self.assertIn("ui.ask", [r["function"]["name"] for r in rows])
        for row in rows:
            for key, prop in row["function"]["parameters"]["properties"].items():
                self.assertTrue(prop.get("description"),
                                f"{row['function']['name']}.{key} 缺 description")
                if prop.get("type") == "array":
                    self.assertIn("items", prop, f"{row['function']['name']}.{key}")
                if prop.get("type") == "object":
                    self.assertIn("properties", prop, f"{row['function']['name']}.{key}")


if __name__ == "__main__":
    unittest.main(verbosity=2)
