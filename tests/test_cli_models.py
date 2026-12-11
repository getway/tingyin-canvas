# -*- coding: utf-8 -*-
"""本机 CLI 的模型清单（`cli_models`）：解析、缓存、以及「谁覆盖谁」。

要锁住的三条：
1. 清单只能来自 CLI 自己的 `--help`（换了版本/账号就变），**不许**在代码里写死模型名；
2. `--help` 有成本（约 2s），同一份要能命中缓存，CLI 升级（mtime 变）要能失效；
3. `agent.models` 是「用户在设置里钉的那个」，不能被候选清单覆盖 —— 覆盖了就是替用户
   选了一个他没选过的模型。
"""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app import routes_agent  # noqa: E402
import app.agent_providers as providers  # noqa: E402
from app.agent_providers import cli_agent, cli_models  # noqa: E402

# 真实帮助文本的形状：说明列按宽度折行，清单在括号里。
HELP = """Usage: codebuddy|cbc [options] [command] [prompt]

Options:
  -p, --print                                      Print response and exit
  --model <model>                                  Model for the current session.
                                                   Please provide the model ID. Currently
                                                   supported: (hy4-preview, hy3,
                                                   deepseek-v4.1-flash, glm-5.3)
  --fallback-model <model>                         Model to switch to automatically
"""

HELP_NO_LIST = """Usage: other-cli [options]

Options:
  --model <model>      Which model to use
"""


class ParseHelpTests(unittest.TestCase):
    def test_reads_wrapped_list(self):
        self.assertEqual(cli_models.parse_help(HELP),
                         ["hy4-preview", "hy3", "deepseek-v4.1-flash", "glm-5.3"])

    def test_dedupes_and_keeps_order(self):
        text = "Options:\n  --model <m> x Currently supported: (b, a, b)\n"
        self.assertEqual(cli_models.parse_help(text), ["b", "a"])

    def test_no_list_is_empty(self):
        self.assertEqual(cli_models.parse_help(HELP_NO_LIST), [])
        self.assertEqual(cli_models.parse_help(""), [])


class CacheTests(unittest.TestCase):
    def test_help_runs_once_then_cache(self):
        with tempfile.TemporaryDirectory() as tmp:
            exe = Path(tmp) / "codebuddy.cmd"
            exe.write_text("@echo off\n", encoding="utf-8")
            calls = []

            def fake_help(argv_exe):
                calls.append(argv_exe)
                return HELP

            with patch.object(cli_agent, "exe_path", return_value=str(exe)), \
                    patch.object(cli_models, "_cache_file", return_value=Path(tmp) / "m.json"), \
                    patch.object(cli_models, "_help_text", side_effect=fake_help):
                first = cli_models.models({})
                second = cli_models.models({})
            self.assertEqual(first, second)
            self.assertEqual(len(calls), 1, "第二次必须命中缓存")
            self.assertEqual(len(first), 4)

    def test_cache_expires_when_cli_changes(self):
        with tempfile.TemporaryDirectory() as tmp:
            exe = Path(tmp) / "codebuddy.cmd"
            exe.write_text("@echo off\n", encoding="utf-8")
            calls = []
            with patch.object(cli_agent, "exe_path", return_value=str(exe)), \
                    patch.object(cli_models, "_cache_file", return_value=Path(tmp) / "m.json"), \
                    patch.object(cli_models, "_help_text",
                                 side_effect=lambda e: calls.append(e) or HELP):
                cli_models.models({})
                exe.write_text("@echo off\nrem upgraded\n", encoding="utf-8")  # mtime 变
                cli_models.models({})
            self.assertEqual(len(calls), 2, "换了 CLI 必须重新问一次")

    def test_missing_cli_is_empty_not_raising(self):
        with patch.object(cli_agent, "exe_path",
                          side_effect=RuntimeError("没装")):
            self.assertEqual(cli_models.models({}), [])
            self.assertEqual(cli_models.options({}), [])


class OptionsTests(unittest.TestCase):
    def _run(self, tmp, help_text=HELP, product=None):
        exe = Path(tmp) / "codebuddy.cmd"
        exe.write_text("@echo off\n", encoding="utf-8")
        if product is not None:
            (Path(tmp) / "product.internal.json").write_text(
                json.dumps(product, ensure_ascii=False), encoding="utf-8")
        with patch.object(cli_agent, "exe_path", return_value=str(exe)), \
                patch.object(cli_models, "_cache_file", return_value=Path(tmp) / "m.json"):
            with patch.object(cli_models, "_help_text", return_value=help_text):
                return cli_models.options({})

    def test_name_is_the_id_that_goes_to_flag(self):
        with tempfile.TemporaryDirectory() as tmp:
            rows = self._run(tmp)
            self.assertEqual([r["name"] for r in rows],
                             ["hy4-preview", "hy3", "deepseek-v4.1-flash", "glm-5.3"])
            for row in rows:
                self.assertEqual(row["id"], row["name"])
                self.assertFalse(row["vision"], "本接法不把图片喂给 CLI，不能自称能看图")
                self.assertEqual(row["domains"], [])

    def test_display_name_from_product_json(self):
        product = {"models": [{"id": "glm-5.3", "name": "GLM-5.3"}]}
        with tempfile.TemporaryDirectory() as tmp:
            rows = {r["name"]: r["label"] for r in self._run(tmp, product=product)}
            self.assertEqual(rows["glm-5.3"], "GLM-5.3")
            self.assertEqual(rows["hy3"], "hy3", "包里没有的就照 id 显示")


class DefaultLabelTests(unittest.TestCase):
    def test_idle_label_is_cli_default(self):
        self.assertEqual(cli_models.default_label({"type": "cli-agent"}),
                         cli_models.FALLBACK_LABEL)

    def test_pinned_model_wins(self):
        self.assertEqual(cli_models.default_label({"models": ["glm-5.3"]}), "glm-5.3")


class ProviderDispatchTests(unittest.TestCase):
    def test_cli_uses_its_own_list(self):
        fake = lambda agent: [{"name": "hy3"}]           # noqa: E731 - 只为断言分派
        with patch.dict(providers.MODEL_LISTS, {"cli_agent": fake}):
            self.assertEqual(providers.model_options({"type": "cli-agent"}),
                             [{"name": "hy3"}])

    def test_http_still_reads_provider_store(self):
        with patch.dict(providers.MODEL_LISTS, {"cli_agent": lambda a: [{"name": "x"}]}), \
                patch.object(providers.openai_http, "model_options",
                             return_value=[{"name": "deepseek-chat"}]):
            self.assertEqual(providers.model_options({"type": "openai-http"}),
                             [{"name": "deepseek-chat"}])

    def test_default_label_only_for_cli(self):
        self.assertEqual(providers.default_model_label({"type": "openai-http"}), "")
        self.assertEqual(providers.default_model_label({"type": "cli-agent"}),
                         cli_models.FALLBACK_LABEL)


class RowMergeTests(unittest.TestCase):
    """`/api/agents` 的合并规则：候选清单归 model_options，models 归用户。"""

    def _merge(self, agent, options, label=""):
        with patch.object(providers, "model_options", return_value=options), \
                patch.object(providers, "default_model_label", return_value=label):
            return routes_agent._with_model_options(agent)

    def test_cli_does_not_overwrite_pinned_model(self):
        row = self._merge({"id": "a", "type": "cli-agent", "models": []},
                          [{"name": "hy3"}, {"name": "glm-5.3"}],
                          cli_models.FALLBACK_LABEL)
        self.assertEqual(row["models"], [], "空的 models 不能被清单填满")
        self.assertEqual(len(row["model_options"]), 2)
        self.assertEqual(row["model_default_label"], cli_models.FALLBACK_LABEL)

    def test_pinned_model_survives(self):
        row = self._merge({"id": "a", "type": "cli-agent", "models": ["glm-5.3"]},
                          [{"name": "hy3"}, {"name": "glm-5.3"}], "glm-5.3")
        self.assertEqual(row["models"], ["glm-5.3"])

    def test_openai_still_fills_models(self):
        row = self._merge({"id": "a", "type": "openai-http", "models": []},
                          [{"name": "deepseek-chat"}])
        self.assertEqual(row["models"], ["deepseek-chat"])
        self.assertEqual(row["model_default_label"], "")


if __name__ == "__main__":
    unittest.main()
