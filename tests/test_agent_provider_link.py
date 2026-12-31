# -*- coding: utf-8 -*-
"""AI 助手关联「设置 → 模型接入」的契约测试。

只测配置解析这一层：地址、Key、模型名、鉴权头从 provider_store 取，
未关联时保持原来的手填行为。不发网络、不碰真实 data/ 目录。
"""
from __future__ import annotations

import asyncio
import sys
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

# 单文件直接跑时 sys.path[0] 是 tests/，不补这一行就找不到 app（2026-12-06 补）。
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from fastapi import HTTPException  # noqa: E402

from app import agent_store, routes_agent  # noqa: E402
from app.agent_providers import openai_http  # noqa: E402


class AgentProviderLinkTests(unittest.TestCase):
    def setUp(self) -> None:
        self.provider = {
            "id": "chat-conn", "label": "聊天连接", "base": "https://api.test.com/v1",
            "enabled": True,
            "auth": {"mode": "header", "header": "Authorization",
                     "prefix": "Bearer ", "secret_ref": "prov_chat"},
            "headers": {"X-Client": "tingyin"},
        }
        self.model = {"id": "chat-conn/chat-model", "provider": "chat-conn",
                      "capability": "text"}

    def _agent(self, **extra) -> dict:
        row = {"id": "a1", "type": "openai-http",
               "provider_ref": "chat-conn", "model_ref": "chat-conn/chat-model"}
        row.update(extra)
        return row

    @patch.object(openai_http.provider_store, "model_of")
    @patch.object(openai_http.provider_store, "provider_of")
    def test_base_url_comes_from_linked_connection(self, provider_of, model_of):
        provider_of.return_value = self.provider
        model_of.return_value = self.model
        agent = self._agent(base_url="https://stale.example/v1")
        self.assertEqual(openai_http.base_url(agent), "https://api.test.com/v1")

    @patch.object(openai_http.provider_store, "provider_of")
    def test_missing_base_fails_with_clear_message(self, provider_of):
        provider_of.return_value = {**self.provider, "base": ""}
        with self.assertRaises(openai_http.ProviderError) as raised:
            openai_http.base_url(self._agent())
        self.assertIn("聊天连接", str(raised.exception))

    @patch.object(openai_http.provider_store, "key_of")
    @patch.object(openai_http.provider_store, "model_of")
    @patch.object(openai_http.provider_store, "provider_of")
    def test_key_comes_from_linked_connection(self, provider_of, model_of, key_of):
        provider_of.return_value = self.provider
        model_of.return_value = self.model
        key_of.return_value = "sk-linked-1234"
        self.assertEqual(openai_http._key(self._agent(_key="sk-stale")), "sk-linked-1234")

    @patch.object(openai_http.provider_store, "key_of")
    @patch.object(openai_http.provider_store, "model_of")
    @patch.object(openai_http.provider_store, "provider_of")
    def test_missing_key_fails_with_actionable_hint(self, provider_of, model_of, key_of):
        provider_of.return_value = self.provider
        model_of.return_value = self.model
        key_of.return_value = ""
        with self.assertRaises(openai_http.ProviderError) as raised:
            openai_http._key(self._agent())
        self.assertIn("模型接入", str(raised.exception))

    @patch.object(openai_http.provider_store, "models")
    @patch.object(openai_http.provider_store, "model_of")
    @patch.object(openai_http.provider_store, "provider_of")
    def test_model_name_strips_provider_prefix(self, provider_of, model_of, models):
        provider_of.return_value = self.provider
        model_of.return_value = self.model
        models.return_value = [self.model]
        self.assertEqual(openai_http.model_of(self._agent()), "chat-model")
        self.assertEqual(openai_http.model_of(self._agent(), "chat-model"), "chat-model")

    @patch.object(openai_http.provider_store, "models")
    @patch.object(openai_http.provider_store, "model_of")
    @patch.object(openai_http.provider_store, "provider_of")
    def test_foreign_model_name_falls_back(self, provider_of, model_of, models):
        provider_of.return_value = self.provider
        model_of.return_value = self.model
        models.return_value = [self.model]
        self.assertEqual(openai_http.model_of(self._agent(), "other-model"), "chat-model")

    @patch.object(openai_http.provider_store, "key_of")
    @patch.object(openai_http.provider_store, "model_of")
    @patch.object(openai_http.provider_store, "provider_of")
    def test_headers_respect_custom_auth(self, provider_of, model_of, key_of):
        provider_of.return_value = self.provider
        model_of.return_value = self.model
        key_of.return_value = "sk-linked"
        headers = openai_http._headers(self._agent())
        self.assertEqual(headers["Authorization"], "Bearer sk-linked")
        self.assertEqual(headers["X-Client"], "tingyin")
        self.assertEqual(headers["Accept"], "text/event-stream")

    @patch.object(openai_http.provider_store, "key_of")
    @patch.object(openai_http.provider_store, "model_of")
    @patch.object(openai_http.provider_store, "provider_of")
    def test_query_auth_goes_into_url(self, provider_of, model_of, key_of):
        provider_of.return_value = {**self.provider, "auth": {
            "mode": "query", "query": "api_key"}}
        model_of.return_value = self.model
        key_of.return_value = "sk-linked"
        url = openai_http._endpoint(self._agent())
        self.assertIn("api_key=sk-linked", url)
        self.assertNotIn("Authorization", openai_http._headers(self._agent()))

    @patch.object(openai_http.provider_store, "provider_of")
    def test_unknown_reference_falls_back_to_manual(self, provider_of):
        provider_of.return_value = None
        agent = {"base_url": "https://manual.example/v1", "_key": "sk-manual",
                 "models": ["manual-model"], "provider_ref": "gone"}
        self.assertEqual(openai_http.base_url(agent), "https://manual.example/v1")
        self.assertEqual(openai_http._key(agent), "sk-manual")
        self.assertEqual(openai_http.model_of(agent), "manual-model")

    def test_foreign_model_name_on_manual_agent_falls_back(self):
        """手填接法也认模型清单：写着 DeepSeek 的助手收到 GLM 型号名不能原样发出去。"""
        agent = {"id": "a2", "type": "openai-http",
                 "base_url": "https://api.deepseek.com/v1",
                 "models": ["deepseek-flash"]}
        self.assertEqual(openai_http.model_of(agent, "deepseek-flash"), "deepseek-flash")
        self.assertEqual(openai_http.model_of(agent, "glm-5.3"), "deepseek-flash")
        self.assertEqual(openai_http.model_of(agent), "deepseek-flash")

    def test_async_client_binds_ipv4_for_domain_and_skips_ipv6_literal(self):
        """域名与 IPv4 目标强制绑 0.0.0.0 避开 Windows IPv6 黑洞；IPv6 字面量保持原样。"""
        import httpx

        # 本机有代理时 transport 走 proxy pool、local_address 不落池；测绑定口径先关代理
        with patch.object(openai_http.proxy_env, "proxy_for", return_value=None):
            c1 = openai_http._async_client("https://api.deepseek.com/v1/chat/completions", httpx.Timeout(5.0))
        try:
            self.assertIsInstance(c1._transport, httpx.AsyncHTTPTransport)
            self.assertEqual(getattr(c1._transport._pool, "_local_address", None), "0.0.0.0")
        finally:
            pass
        with patch.object(openai_http.proxy_env, "proxy_for", return_value=None):
            c2 = openai_http._async_client("http://[::1]:11434/v1/chat/completions", httpx.Timeout(5.0))
        self.assertIsNone(getattr(c2._transport._pool, "_local_address", None))

    def test_no_reference_keeps_legacy_behavior(self):
        agent = {"base_url": "https://manual.example/v1", "_key": "sk-manual",
                 "models": ["manual-model"]}
        self.assertEqual(openai_http.base_url(agent), "https://manual.example/v1")
        self.assertEqual(openai_http._key(agent), "sk-manual")
        self.assertEqual(openai_http.model_of(agent), "manual-model")
        self.assertEqual(openai_http._headers(agent)["Authorization"], "Bearer sk-manual")

    @patch.object(openai_http.provider_store, "models")
    @patch.object(openai_http.provider_store, "model_of")
    @patch.object(openai_http.provider_store, "provider_of")
    def test_models_of_resolves_linked_connection(self, provider_of, model_of, models):
        provider_of.return_value = self.provider
        model_of.return_value = self.model
        models.return_value = [self.model]
        from app import agent_vision

        agent = self._agent()
        self.assertEqual(openai_http.models_of(agent), ["chat-model"])
        # 没显式 model 时，视觉判断要能读到关联连接的模型名
        self.assertEqual(agent_vision._model_name(agent), "chat-model")

    @patch.object(openai_http.provider_store, "models")
    @patch.object(openai_http.provider_store, "model_of")
    @patch.object(openai_http.provider_store, "provider_of")
    def test_other_entrypoints_see_linked_models(self, provider_of, model_of, models):
        provider_of.return_value = self.provider
        model_of.return_value = None
        models.return_value = [self.model]
        self.assertEqual(openai_http.models_of(self._agent(model_ref="")), ["chat-model"])

    def test_sanitize_keeps_reference_fields(self):
        row = agent_store.sanitize({"provider_ref": "chat-conn",
                                    "model_ref": "chat-conn/chat-model"})
        self.assertEqual(row["provider_ref"], "chat-conn")
        self.assertEqual(row["model_ref"], "chat-conn/chat-model")
        self.assertEqual(agent_store.sanitize({})["provider_ref"], "")

    def test_max_tokens_zero_means_auto(self):
        """0 = 不传 max_tokens，交给上游模型默认；显式值仍要保留。"""
        self.assertEqual(agent_store.sanitize({"max_tokens": 0})["max_tokens"], 0)
        self.assertEqual(agent_store.sanitize({})["max_tokens"], 0)
        self.assertEqual(agent_store.sanitize({"max_tokens": 4096})["max_tokens"], 4096)


class AgentTestStateTests(unittest.TestCase):
    """“测试过”是服务端事实，不是前端表单里自己勾一下。"""

    def test_sanitize_keeps_test_state_but_ignores_client_forgery(self):
        row = agent_store.sanitize({}, {
            "tested_at": 123, "last_test_at": 124, "last_test_ok": True,
            "last_test_model": "deepseek-chat",
        })
        self.assertEqual(row["tested_at"], 123)
        self.assertEqual(row["last_test_at"], 124)
        self.assertTrue(row["last_test_ok"])
        self.assertEqual(row["last_test_model"], "deepseek-chat")
        forged = agent_store.sanitize({"tested_at": 999, "last_test_ok": True})
        self.assertEqual(forged["tested_at"], 0)
        self.assertFalse(forged["last_test_ok"])

    def test_test_endpoint_marks_agent_tested(self):
        with patch.object(routes_agent, "_raw_or_404", return_value={"id": "a1"}), \
             patch.object(routes_agent.providers, "test", new_callable=AsyncMock) as probe, \
             patch.object(routes_agent.agent_store, "mark_tested") as mark:
            probe.return_value = {"ok": True, "latency_ms": 42, "model": "deepseek-chat"}
            out = asyncio.run(routes_agent.test_agent("a1", {"model": "deepseek-chat"}))
        self.assertTrue(out["ok"])
        mark.assert_called_once_with("a1", True, "deepseek-chat")


class AgentSetupGuidanceTests(unittest.TestCase):
    """没配助手时的 400 要给出可执行的配置路径，不只是状态码。"""

    @patch.object(routes_agent.agent_store, "binding_of", return_value="")
    @patch.object(routes_agent.agent_store, "list_agents", return_value=[])
    @patch.object(routes_agent.agent_store, "get_agent", return_value=None)
    def test_no_agent_error_points_to_config_path(self, _get, _list, _binding):
        with self.assertRaises(HTTPException) as raised:
            routes_agent._pick_agent("", "canvas-x")
        self.assertEqual(raised.exception.status_code, 400)
        detail = str(raised.exception.detail)
        self.assertIn("还没有配置可用的助手", detail)
        self.assertIn("设置 → AI 助手", detail)
        self.assertIn("测试", detail)


class AgentUiContractTests(unittest.TestCase):
    """LLM 厂商只进 AI 助手；没测通的助手只留在设置里。"""

    @classmethod
    def setUpClass(cls) -> None:
        root = Path(__file__).resolve().parent.parent
        cls.settings = (root / "static/js/settings-modal.js").read_text(encoding="utf-8")
        cls.global_agent = (root / "static/js/global-agent.js").read_text(encoding="utf-8")
        cls.wizard = (root / "static/js/provider-wizard.js").read_text(encoding="utf-8")
        cls.agent_vendors = (root / "app/agent_vendors.py").read_text(encoding="utf-8")

    def test_llm_vendor_picker_lives_in_ai_assistant(self):
        """助手表单只列「能对话」的厂商，清单由服务端 /api/agents/vendors 下发。

        2026-12-06 起筛选不在前端做了：原先的 agIsLlmVendor() 与
        /api/model-providers/vendors 都已撤掉，改成后端 agent_vendors.catalog()
        用 serves_chat() 过滤 —— 前端不抄判据，加一家厂商只改数据。
        """
        self.assertIn('id="smAgVendorGrid"', self.settings)
        self.assertIn("api('/api/agents/vendors')", self.settings)
        self.assertIn("vendor && vendor.policy_id", self.settings)
        # 与模型接入同一体验（2026-12-03）：卡片 + 控制台 / 文档链接直接摆在卡上
        self.assertIn('class="sm-ag-vcard', self.settings)
        self.assertIn("前往厂商控制台", self.wizard)
        self.assertIn("esc(v.console)", self.settings)
        self.assertIn("esc(v.docs)", self.settings)
        # 服务端那一层：判据是「domains 含 text」，不是「全是 text」
        self.assertIn("def serves_chat(vendor", self.agent_vendors)
        self.assertIn('return "text" in domains', self.agent_vendors)
        self.assertIn("if not serves_chat(vendor):", self.agent_vendors)

    def test_assistant_presets_are_chat_models_only(self):
        """预设型号按用途过滤在后端做，前端拿到的 mode.models 已是干净的对话型号。

        2026-12-06：A2A Fans 的 5 条预设全是生图型号，曾自动填进助手的「模型」框，
        导致用 Image 2 测 /chat/completions 必失败、卡片挂「未测试 · 对话里隐藏」。
        前端只拿到字符串数组判不了用途，所以过滤必须落在 agent_vendors.api_mode。
        """
        self.assertIn('"chat" in (item.get("uses") or [])', self.agent_vendors)
        # 没有对话预设时给明确出路，别把空模型框留给「保存后必然测不通」
        self.assertIn("这家预设没有对话型号", self.settings)
        self.assertIn("点「拉取模型」取真实清单", self.settings)

    def test_untested_agents_are_hidden_in_chat(self):
        """没测通的助手不进对话下拉，且要有去处（2026-12-12 对齐现行实现）。

        895f139 拆除任务台「快速接入」后，`/test` 与「已保存，但测试没通过」这两条
        内联话术已从 global-agent.js 撤掉（用户拍板「彻底删」）；测试入口唯一收敛到
        设置页（settings-modal.js 的 `/test` 与本机 CLI 草稿的 `/test-draft`）。
        所以这里锁的是现行链路：对话侧过滤 + 指路设置；测试动作与两态徽标在设置侧。
        """
        # 对话侧：过滤只有这一处，与 canvas-agent.js 的 panelAgents 同口径
        self.assertIn("return !!a.tested_at && a.last_test_ok !== false;", self.global_agent)
        # 没测通时不许只给一句 400：指路「设置 → AI 助手」点「测试」
        self.assertIn("点「测试」，成功后才会出现在这里", self.global_agent)
        self.assertIn("s.open('pipelines')", self.global_agent)
        # 设置侧：测试动作真的存在，且测完落盘（刷新徽标）——对话侧的过滤才有人喂
        self.assertIn("'/api/agents/' + encodeURIComponent(id) + '/test'", self.settings)
        self.assertIn("await loadAgents();  // 刷新“已测试 / 未测试”徽标", self.settings)
        # 两态都要看得出来：测过且通过 / 测过但最近失败
        self.assertIn("var tested = !!a.tested_at && a.last_test_ok !== false;", self.settings)
        self.assertIn("var failed = !!a.tested_at && a.last_test_ok === false;", self.settings)
        # 本机 CLI 草稿（未落盘）也有测试路：先去终端登录这件事只能测了才知道
        self.assertIn("'/api/agents/test-draft'", self.settings)

    def test_generation_wizard_hides_llm_only_vendors(self):
        self.assertIn("function isLlmOnly(v)", self.wizard)
        block = self.wizard[self.wizard.index("function renderGrid()"):
                            self.wizard.index("async function loadVendors()")]
        self.assertIn("state.vendors.filter(function (v) { return !isLlmOnly(v); })", block)
        self.assertIn("已移到「AI 助手」里配置", block)


if __name__ == "__main__":
    unittest.main()
