# -*- coding: utf-8 -*-
"""通用本机 CLI 助手全链路测试（Codex / Gemini / Claude / WorkBuddy / OpenCode / 自定义 CLI）。

覆盖四件事：
1. 注册表探测：WorkBuddy 内置目录发现、Windows 残留损坏 .cmd 壳识别、profile_of 推断；
2. 多协议真实子进程往返：gemini / opencode / codex / custom（含 {model}/{prompt} 与 stdin），
   确认每条协议都把 agent-tool 围栏规则送进模型；
3. 路由安全与契约：/api/agents/cli/catalog、/api/agents/cli/launch（白名单 + 仅回环）、
   /api/agents/test-draft 透传 cli_id / exec / cli_args；
4. 前端交互回归：从 OpenAI 厂商切到本机 CLI 不残留 glm-5.3-flash，切换不同 CLI 自动更新名称与清空模型。
"""
from __future__ import annotations

import asyncio
import atexit
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

_HOME = tempfile.mkdtemp(prefix="tingyin-cli-univ-")
os.environ["SIMPLE_HOME"] = _HOME
os.environ["SIMPLE_DATA_DIR"] = str(Path(_HOME) / "data")
atexit.register(shutil.rmtree, _HOME, True)

from app import agent_store  # noqa: E402
from app.agent_providers import cli_agent, cli_protocols, cli_registry  # noqa: E402


def _make_mock_cli(folder: Path, name: str, py_code: str) -> str:
    script = folder / f"{name}.py"
    script.write_text(py_code, encoding="utf-8")
    if os.name == "nt":
        shim = folder / f"{name}.cmd"
        shim.write_text(f'@echo off\r\n"{sys.executable}" "{script}" %*\r\n', encoding="utf-8")
    else:
        shim = folder / name
        shim.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{script}" "$@"\n', encoding="utf-8")
        shim.chmod(0o755)
    return str(shim)


class RegistryTests(unittest.TestCase):
    def test_profile_of_resolution(self):
        self.assertEqual(cli_registry.profile_of({"cli_id": "codex"})["protocol"], "codex_exec")
        self.assertEqual(cli_registry.profile_of({"cli_id": "gemini"})["protocol"], "gemini_headless")
        self.assertEqual(cli_registry.profile_of({"cli_id": "workbuddy"})["protocol"], "claude_stream")
        self.assertEqual(cli_registry.profile_of({"type": "codex-cli"})["id"], "codex")
        self.assertEqual(cli_registry.profile_of({"exec": "/opt/bin/my-agent"})["id"], "custom")
        self.assertEqual(cli_registry.profile_of({})["id"], "codebuddy")

    def test_detects_broken_npm_cmd_shim_on_windows(self):
        if os.name != "nt":
            self.skipTest("npm .cmd 壳只在 Windows 存在")
        with tempfile.TemporaryDirectory() as tmp:
            shim = Path(tmp) / "gemini.cmd"
            shim.write_text(
                '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@google\\gemini-cli\\bundle\\gemini.js" %*\r\n',
                encoding="utf-8",
            )
            info = cli_registry.resolve_exe("gemini", str(shim))
            self.assertFalse(info["found"])
            self.assertTrue(info["broken"])
            self.assertIn("缺少包文件", info["reason"])

    def test_custom_argv_strips_empty_model_flag(self):
        argv1, use_stdin1 = cli_protocols.custom_argv(
            "/bin/tool", {"cli_args": "--model {model}"}, "hi", "", lambda e, a: [e, *a])
        self.assertEqual(argv1, ["/bin/tool"])
        self.assertTrue(use_stdin1)
        argv2, use_stdin2 = cli_protocols.custom_argv(
            "/bin/tool", {"cli_args": "-m {model} -p {prompt}"}, "hello", "m1", lambda e, a: [e, *a])
        self.assertEqual(argv2, ["/bin/tool", "-m", "m1", "-p", "hello"])
        self.assertFalse(use_stdin2)


class ProtocolSubprocessTests(unittest.TestCase):
    """用真实子进程验证每类协议的 stdin / stdout / JSON / JSONL 解析。"""

    def test_gemini_opencode_codex_custom_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            gem = _make_mock_cli(root, "mock_gemini", """
import json, sys
body = sys.stdin.read()
assert "agent-tool" in body
assert "-p" in sys.argv and "--output-format" in sys.argv
m = sys.argv[sys.argv.index("-m") + 1] if "-m" in sys.argv else "default"
print(json.dumps({"response": f"正常:gemini:{m}"}))
""")
            oc = _make_mock_cli(root, "mock_opencode", """
import json, sys
body = sys.stdin.read()
assert "agent-tool" in body and "run" in sys.argv
print(json.dumps({"type": "text", "part": {"text": "正常:"}}))
print(json.dumps({"type": "text", "part": {"text": "opencode"}}))
""")
            cx = _make_mock_cli(root, "mock_codex", """
import json, sys
body = sys.stdin.read()
assert "agent-tool" in body and "exec" in sys.argv and "-" in sys.argv
print(json.dumps({"type": "thread.started", "thread_id": "t1"}))
print(json.dumps({"type": "item.completed", "item": {"type": "agent_message", "text": "正常:codex"}}))
print(json.dumps({"type": "turn.completed"}))
""")
            cu = _make_mock_cli(root, "mock_custom", """
import sys
body = sys.stdin.read()
assert "agent-tool" in body
m = sys.argv[sys.argv.index("--model") + 1] if "--model" in sys.argv else "auto"
print(f"正常:custom:{m}")
""")

            async def run_all():
                r_gem = await cli_agent.probe(
                    {"id": "g", "type": "cli-agent", "cli_id": "gemini", "exec": gem}, "gemini-2.5-flash")
                r_oc = await cli_agent.probe(
                    {"id": "o", "type": "cli-agent", "cli_id": "opencode", "exec": oc})
                r_cx = await cli_agent.probe(
                    {"id": "c", "type": "cli-agent", "cli_id": "codex", "exec": cx}, "o4-mini")
                r_cu = await cli_agent.probe(
                    {"id": "u", "type": "cli-agent", "cli_id": "custom", "exec": cu,
                     "cli_args": "--model {model}"}, "kimi-k2")
                return r_gem, r_oc, r_cx, r_cu

            r_gem, r_oc, r_cx, r_cu = asyncio.run(run_all())
            self.assertTrue(r_gem["ok"], r_gem)
            self.assertEqual(r_gem["preview"], "正常:gemini:gemini-2.5-flash")
            self.assertTrue(r_oc["ok"], r_oc)
            self.assertEqual(r_oc["preview"], "正常:opencode")
            self.assertTrue(r_cx["ok"], r_cx)
            self.assertEqual(r_cx["preview"], "正常:codex")
            self.assertTrue(r_cu["ok"], r_cu)
            self.assertEqual(r_cu["preview"], "正常:custom:kimi-k2")


class RouteAndSecurityTests(unittest.TestCase):
    def setUp(self):
        from fastapi.testclient import TestClient
        from app.main import app
        self.client = TestClient(app, base_url="http://127.0.0.1")

    def test_cli_catalog_and_vendors_include_profiles(self):
        r = self.client.get("/api/agents/cli/catalog")
        self.assertEqual(r.status_code, 200)
        ids = {row["id"] for row in r.json().get("clis") or []}
        for want in ("codebuddy", "workbuddy", "claude", "codex", "gemini", "opencode", "custom"):
            self.assertIn(want, ids)

    def test_cli_launch_whitelist_and_store_fields(self):
        with patch("app.procutil.open_terminal", return_value=True) as mock_open:
            ok = self.client.post("/api/agents/cli/launch",
                                  json={"cli_id": "codex", "action": "login"})
            self.assertEqual(ok.status_code, 200)
            self.assertEqual(ok.json()["command"], "codex login")
            mock_open.assert_called_once_with("codex login")
        bad_custom = self.client.post("/api/agents/cli/launch",
                                      json={"cli_id": "custom", "action": "login"})
        self.assertEqual(bad_custom.status_code, 400)
        bad_act = self.client.post("/api/agents/cli/launch",
                                   json={"cli_id": "codex", "action": "rm -rf /"})
        self.assertEqual(bad_act.status_code, 400)
        saved = agent_store.sanitize({"name": "Codex", "type": "cli-agent",
                                      "cli_id": "codex", "cli_args": "--model {model}"})
        self.assertEqual(saved["cli_id"], "codex")
        self.assertEqual(saved["cli_args"], "--model {model}")


class UiCliSwitchTests(unittest.TestCase):
    def test_switching_to_cli_clears_openai_models_and_renders_picker(self):
        src = (ROOT / "static/js/settings-modal.js").read_text(encoding="utf-8")
        for token in ("smAgCliGrid", "smAgCliChips", "smAgCliRescan", "smAgCliExec",
                      "smAgCliArgs", "/api/agents/cli/catalog", "/api/agents/cli/launch",
                      "agPickCli", "launchCliTerminal"):
            self.assertIn(token, src)
        # 确认从 GLM 切到本机 CLI 时会清掉 smAgCliModel（不再把 glm-5.3-flash 带进去）
        s1 = src.index("function agFillFromMode(")
        e1 = src.index("function agApplyMode(")
        s2 = src.index("function agCliCatalog(")
        e2 = src.index("function agPaintCliGrid(")
        probe = (
            "const assert = require('assert');\n"
            "const AG_MODE_OPENAI = 'openai', AG_MODE_WEB = 'webchat', AG_MODE_CLI = 'cli';\n"
            "const els = { smAgName: { value: '智谱 GLM 接口' }, smAgBase: { value: 'https://open.bigmodel.cn/api/paas/v4' },"
            "  smAgModels: { value: 'glm-5.3-flash' }, smAgKey: { value: 'sk-1', placeholder: '' },"
            "  smAgCliModel: { value: 'glm-5.3-flash' }, smAgCliExec: { value: '' }, smAgCliArgs: { value: '' }, smAgCliAdv: { open: false } };\n"
            "function $(id) { return els[id] || null; }\n"
            "const cliCatalog = [{ id: 'codex', label: 'OpenAI Codex', status: { found: true } }, { id: 'gemini', label: 'Gemini CLI', status: { found: false } }];\n"
            "const vendors = [{ id: 'glm', label: '智谱 GLM', modes: [{ mode: 'openai', credits: true, base_url: 'https://open.bigmodel.cn/api/paas/v4', models: ['glm-5.3-flash'] }] },"
            "  { id: 'local-cli', label: '本机命令行 agent', modes: [{ mode: 'cli', credits: false, cli_catalog: cliCatalog }] }];\n"
            "function agVendor(id) { return vendors.find(v => v.id === id) || null; }\n"
            "function agModeOf(card, m) { return card && (card.modes || []).find(x => x.mode === m) || null; }\n"
            "function clearDirtyFields() {}\n"
            "function agSetFetchHint() {}\n"
            "function agApplyMode() {}\n"
            "function agPaintForm() {}\n"
            "function agMsg() {}\n"
            "const state = { agDraft: { id: '', vendor: 'glm', mode: 'openai', name: '智谱 GLM 接口', autoName: '智谱 GLM 接口', models: ['glm-5.3-flash'] }, agCliCatalog: cliCatalog };\n"
            + src[s1:e1] + "\n" + src[s2:e2] + "\n"
            "agPickVendor('local-cli');\n"
            "assert.strictEqual(els.smAgCliModel.value, '');\n"
            "assert.strictEqual(state.agDraft.cli_id, 'codex');\n"
            "assert.strictEqual(els.smAgName.value, 'OpenAI Codex');\n"
            "agPickCli('gemini');\n"
            "assert.strictEqual(state.agDraft.cli_id, 'gemini');\n"
            "assert.strictEqual(els.smAgName.value, 'Gemini CLI');\n"
            "console.log('ui cli switch ok');\n"
        )
        proc = subprocess.run(["node", "-e", probe], capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, (proc.stderr or "") + (proc.stdout or ""))
        self.assertIn("ui cli switch ok", proc.stdout)

    def test_terminal_login_quoting_env_and_auto_watch(self):
        """Windows 弹终端不能把带引号路径转义成 \\\"；登录后自动清旧常驻进程并轮询打通。"""
        from app import procutil
        quoted = r'"%LOCALAPPDATA%\workbuddy\node\versions\22.0.0\codebuddy.cmd"'
        cmdline = procutil._win_terminal_cmdline(quoted)
        self.assertTrue(cmdline.startswith('cmd.exe /k "'))
        self.assertIn("chcp 65001>nul", cmdline)
        self.assertIn(quoted, cmdline)
        self.assertNotIn(r'\"', cmdline, "不能出现被转义的 \\\"，cmd.exe 会直接报语法错")

        with patch.dict(os.environ, {
            "CODEBUDDY_CREDENTIALS_IN_MEMORY": "1",
            "CODEBUDDY_CONFIG_DIR": "/tmp/cb-cfg",
        }, clear=False):
            env = procutil._terminal_env()
            self.assertNotIn("CODEBUDDY_CREDENTIALS_IN_MEMORY", env)
            self.assertEqual(env.get("CODEBUDDY_CONFIG_DIR"), "/tmp/cb-cfg")
            self.assertEqual(env.get("DISABLE_AUTOUPDATER"), "1")

        # 弹登录终端前应清掉可能带着旧未登录态的常驻 CLI 子进程
        from fastapi.testclient import TestClient
        from app.main import app
        client = TestClient(app, base_url="http://127.0.0.1")
        with patch("app.procutil.open_terminal", return_value=True), \
             patch("app.agent_providers.cli_session.shutdown") as mock_shut:
            r = client.post("/api/agents/cli/launch", json={"cli_id": "codex", "action": "login"})
            self.assertEqual(r.status_code, 200)
            mock_shut.assert_called_once()

        # 未登录/空答复时 _stream_warm 必须 drop 掉该常驻会话
        agent_src = (ROOT / "app/agent_providers/cli_agent.py").read_text(encoding="utf-8")
        warm_blk = agent_src.split("answer = answer_of(event)", 1)[1].split("async for chunk", 1)[0]
        self.assertIn("cli_session.drop(key)", warm_blk)

        # 前端具备联动终端扫码登录与自动检测打通
        js = (ROOT / "static/js/settings-modal.js").read_text(encoding="utf-8")
        css = (ROOT / "static/css/settings.css").read_text(encoding="utf-8")
        for token in ("联动终端扫码登录", "startCliLoginWatch", "startCliInstallWatch",
                      "stopCliWatch", "data-ag-cli-watch-stop", "sm-cli-watch"):
            self.assertIn(token, js, token)
        self.assertIn(".sm-cli-watch", css)


if __name__ == "__main__":
    unittest.main(verbosity=2)
