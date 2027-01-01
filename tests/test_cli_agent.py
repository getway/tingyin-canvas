# -*- coding: utf-8 -*-
"""本机命令行 agent 作为助手的契约测试。

只测拼装与解析这一层：不启动子进程、不发网络，也不要求本机装好那个 CLI。

两条必须锁住的契约：
1. **不许带 `--dangerously-skip-permissions`**（R6：安全面只收不放）；
2. **未登录的英文提示不能被当成助手正文** —— 实测 CLI 未登录时把它写进 stdout 且
   exit code 仍是 0，不识别就会让用户以为「模型只会说这一句」。
"""
from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app.agent_providers import cli_agent  # noqa: E402
from app.agent_providers import kind_of  # noqa: E402
from app.agent_providers.openai_http import ProviderError  # noqa: E402


class CliCommandTests(unittest.TestCase):
    def _argv(self, agent=None, **kwargs):
        with patch.object(cli_agent, "exe_path", return_value="/usr/bin/codebuddy"):
            return cli_agent.command(agent or {"id": "a1"}, "你好", **kwargs)

    def test_registered_as_provider(self):
        self.assertEqual(kind_of({"type": "cli-agent"}), "cli_agent")
        self.assertEqual(kind_of({"type": "cli_agent"}), "cli_agent")

    def test_headless_text_output(self):
        argv = self._argv()
        self.assertIn("-p", argv)
        # 不用 json：实测未登录时会回一条 result 为空的「假成功」，text 至少把
        # 正文与错误分在 stdout/stderr 两个流里（见 cli_agent 模块注释）。
        self.assertEqual(argv[argv.index("--output-format") + 1], "text")

    def test_never_bypasses_permissions(self):
        """headless 想用工具确实要跳过权限，但这条助手不需要工具，也就不许开这个口子。"""
        argv = " ".join(self._argv())
        self.assertNotIn("dangerously-skip-permissions", argv)
        self.assertIn("--disallowedTools", argv)

    def test_tools_are_denied_explicitly(self):
        argv = self._argv()
        denied = argv[argv.index("--disallowedTools") + 1]
        for tool in ("Bash", "Write", "Edit", "WebFetch"):
            self.assertIn(tool, denied)

    def test_tool_definitions_are_removed_at_source(self):
        """``--tools ""`` 必须在两条命令里都带上（2026-12-12 现场）。

        只 ``--disallowedTools`` 禁执行，工具 schema 仍会作为函数下发：模型照样
        能发起 Bash 函数调用，然后停在授权等一个桥接层永远不会回的包——整轮
        卡到 300 秒超时。定义都不给，围栏才是唯一出口。
        """
        with patch.object(cli_agent, "exe_path", return_value="/usr/bin/codebuddy"):
            warm = cli_agent.warm_command({"id": "a1"}, "")
        for argv in (self._argv(), warm):
            self.assertIn("--tools", argv)
            self.assertEqual(argv[argv.index("--tools") + 1], "")

    def test_system_prompt_carries_role_context_and_tool_rule(self):
        agent = {"id": "a1", "system_prompt": "你是分镜助手"}
        argv = self._argv(agent, context="画布有 3 个节点")
        system = argv[argv.index("--append-system-prompt") + 1]
        self.assertIn("你是分镜助手", system)
        self.assertIn("画布有 3 个节点", system)
        self.assertIn("agent-tool", system)

    def test_history_goes_into_prompt_not_system(self):
        history = [{"role": "user", "content": "上一轮的话"},
                   {"role": "assistant", "content": "上一轮的回答"}]
        argv = self._argv(history=history)
        system = argv[argv.index("--append-system-prompt") + 1]
        self.assertNotIn("上一轮的话", system)
        self.assertIn("上一轮的话", argv[-1])

    def test_model_passed_only_when_given(self):
        self.assertNotIn("--model", self._argv())
        argv = self._argv(model="some-model")
        self.assertEqual(argv[argv.index("--model") + 1], "some-model")

    def test_missing_cli_speaks_human(self):
        # 目录扫描也要断掉，否则这台机器上真装了就能让断言「找得到」→ 用例变脆。
        with patch.object(cli_agent.shutil, "which", return_value=None), \
                patch.object(cli_agent, "_bin_dirs", return_value=[]), \
                patch.dict(os.environ, {cli_agent.ENV_EXEC: ""}, clear=False):
            with self.assertRaises(ProviderError) as raised:
                cli_agent.exe_path({})
        self.assertIn("没有找到本机命令行 agent", str(raised.exception))
        self.assertIn("npm install -g", str(raised.exception))

    def test_found_without_path_via_known_dirs(self):
        """PATH 上没有，但装在某个 bin 目录里 —— 必须找到（不能靠用户配 PATH）。"""
        with tempfile.TemporaryDirectory() as tmp:
            exe = Path(tmp) / "codebuddy.cmd"
            exe.write_text("@echo off\n", encoding="utf-8")
            with patch.object(cli_agent.shutil, "which", return_value=None), \
                    patch.object(cli_agent, "_bin_dirs", return_value=[tmp]), \
                    patch.dict(os.environ, {cli_agent.ENV_EXEC: ""}, clear=False):
                got = cli_agent.exe_path({})
        self.assertEqual(os.path.basename(got), "codebuddy.cmd")

    def test_env_exec_path_wins(self):
        """显式配了完整路径就用它，不再被 PATH 上的同名命令抢走。"""
        with tempfile.TemporaryDirectory() as tmp:
            exe = Path(tmp) / "my-agent.cmd"
            exe.write_text("@echo off\n", encoding="utf-8")
            with patch.object(cli_agent.shutil, "which", return_value=r"C:\other\codebuddy.cmd"), \
                    patch.dict(os.environ, {cli_agent.ENV_EXEC: str(exe)}, clear=False):
                got = cli_agent.exe_path({})
        self.assertEqual(Path(got), Path(os.path.normpath(str(exe))))

    def test_env_exec_missing_says_which_path(self):
        """配错了要说出那个路径，而不是笼统的「没找到」。"""
        bad = os.path.join(tempfile.gettempdir(), "no-such-cli-xyz.cmd")
        with patch.dict(os.environ, {cli_agent.ENV_EXEC: bad}, clear=False):
            with self.assertRaises(ProviderError) as raised:
                cli_agent.exe_path({})
        self.assertIn("no-such-cli-xyz", str(raised.exception))

    def test_detect_reports_both_ways(self):
        with patch.object(cli_agent, "exe_path", return_value=r"C:\x\codebuddy.cmd"):
            self.assertEqual(cli_agent.detect(), {"found": True, "path": r"C:\x\codebuddy.cmd",
                                                  "hint": ""})
        with patch.object(cli_agent, "exe_path", side_effect=ProviderError("没有找到")):
            got = cli_agent.detect()
        self.assertFalse(got["found"])
        self.assertIn("npm install -g", got["hint"])


class CliSpawnEnvTests(unittest.TestCase):
    """拉起 CLI 时不许把宿主会话变量带下去（2026-12-09 实测踩到）。"""

    def test_host_session_env_is_stripped(self):
        fake = {"CODEBUDDY_CREDENTIALS_IN_MEMORY": "1", "CODEBUDDY_SESSION_ID": "abc",
                "PATH": "/usr/bin", "CODEBUDDY_CONFIG_DIR": r"C:\cliconf"}
        with patch.dict(os.environ, fake, clear=True):
            env = cli_agent._child_env()
        # CREDENTIALS_IN_MEMORY 会让 CLI 不读盘上的登录态 → 用户登录了还说没登录
        self.assertNotIn("CODEBUDDY_CREDENTIALS_IN_MEMORY", env)
        self.assertNotIn("CODEBUDDY_SESSION_ID", env)
        self.assertEqual(env["PATH"], "/usr/bin")
        # 换配置目录是用户明确的意图，必须留着
        self.assertEqual(env["CODEBUDDY_CONFIG_DIR"], r"C:\cliconf")
        self.assertEqual(env["DISABLE_AUTOUPDATER"], "1")

    def test_model_rejection_lists_supported(self):
        audit = ("400 model [hy3] is not allowed for user type [personal_standard_user]\n"
                 "Currently supported models for your account:\n"
                 "  - hy4-preview\n  - deepseek-v4.1-flash\n")
        msg = cli_agent.failure_message("", audit)
        self.assertIn("hy3", msg)
        self.assertIn("deepseek-v4.1-flash", msg)

    def test_model_rejection_without_list_still_human(self):
        msg = cli_agent.failure_message("", "400 model [x1] service info not found")
        self.assertIn("模型不能用", msg)
        self.assertNotIn("service info not found", msg)


class CliParseTests(unittest.TestCase):
    def test_object_response(self):
        self.assertEqual(cli_agent.parse_output('{"response": "正常", "metadata": {}}'), "正常")

    def test_message_array_takes_last(self):
        raw = '[{"type":"assistant","message":"中间"},{"type":"assistant","message":"最后一句"}]'
        self.assertEqual(cli_agent.parse_output(raw), "最后一句")

    def test_text_body_is_not_reparsed_as_json(self):
        """text 模式下正文就是原文：不能因为里面恰好有一行 json 就去解析它。

        模型回复里带一段 json 示例是常态，解析会把它整段吞掉。
        """
        raw = '给你一份配置：\n{"response": "这是示例"}'
        self.assertEqual(cli_agent.parse_output(raw), raw)

    def test_plain_text_falls_back(self):
        self.assertEqual(cli_agent.parse_output("就是一句普通的话"), "就是一句普通的话")

    def test_ansi_is_stripped(self):
        self.assertEqual(cli_agent.parse_output("\x1b[32m正常\x1b[0m"), "正常")

    def test_not_logged_in_is_an_error_not_reply(self):
        raw = "Authentication required. Please use /login command to sign in to your account"
        with self.assertRaises(ProviderError) as raised:
            cli_agent.parse_output(raw)
        self.assertIn("/login", str(raised.exception))
        self.assertIn("终端", str(raised.exception))

    def test_json_without_body_is_not_a_reply(self):
        """实测：json 模式未登录时回一条 result 为空的「假成功」，一个字都没有。"""
        raw = '[{"type":"result","subtype":"success","is_error":false,"result":""}]'
        self.assertEqual(cli_agent.parse_output(raw), "")

    def test_empty_output_is_empty(self):
        self.assertEqual(cli_agent.parse_output("   "), "")


class CliFailureTests(unittest.TestCase):
    """stdout 空时的话术。实测：认证错误在 stderr，且退出码仍是 0。"""

    def test_auth_error_in_stderr_wins(self):
        msg = cli_agent.failure_message("", "Authentication required. Please use /login")
        self.assertIn("/login", msg)
        self.assertIn("终端", msg)

    def test_plain_stderr_is_reported_verbatim(self):
        msg = cli_agent.failure_message("", "Error: something broke")
        self.assertIn("报错", msg)
        self.assertIn("something broke", msg)

    def test_silent_exit_is_not_success(self):
        msg = cli_agent.failure_message("", "")
        self.assertIn("没有返回回复", msg)


class CliWrapTests(unittest.TestCase):
    def test_windows_cmd_shim_goes_through_cmd(self):
        with patch.object(cli_agent.os, "name", "nt"):
            argv = cli_agent._wrap(r"C:\node\codebuddy.cmd", ["-p", "hi"])
        self.assertEqual(argv[:3], ["cmd.exe", "/c", r"C:\node\codebuddy.cmd"])

    def test_posix_exec_directly(self):
        with patch.object(cli_agent.os, "name", "posix"):
            argv = cli_agent._wrap("/usr/local/bin/codebuddy", ["-p", "hi"])
        self.assertEqual(argv[0], "/usr/local/bin/codebuddy")


class NpmShimTests(unittest.TestCase):
    """npm 的 .cmd 只是一层壳，必须绕开 cmd 直接跑 node。

    起因（2026-12-09 实测）：cmd 在换行处断行，多行的 --append-system-prompt 被截成
    第一行，后面的用户 prompt 整条丢失，表现为 stdout / stderr 双空、退出码 0 ——
    看着像「没反应」，其实是命令被切成了两半。
    """

    def _shim(self, tmp: Path, with_entry: bool = True) -> Path:
        if with_entry:
            script = tmp / "node_modules" / "pkg" / "bin" / "cli"
            script.parent.mkdir(parents=True)
            script.write_text("// entry\n", encoding="utf-8")
        shim = tmp / "codebuddy.cmd"
        body = ('@ECHO off\n"%_prog%"  "%dp0%node_modules/pkg/bin/cli" %*\n'
                if with_entry else "@ECHO off\n" + '"%_prog%"  "%dp0%main.js" %*\n')
        shim.write_text(body, encoding="utf-8")
        return shim

    def test_shim_entry_is_launched_without_cmd(self):
        with tempfile.TemporaryDirectory() as raw:
            tmp = Path(raw)
            shim = self._shim(tmp)
            node = tmp / "node.exe"
            node.write_text("", encoding="utf-8")       # 只需存在
            with patch.object(cli_agent.os, "name", "nt"):
                argv = cli_agent._wrap(str(shim), ["-p", "--output-format", "text", "你好"])
            self.assertNotIn("cmd.exe", argv[0].lower())
            self.assertEqual(argv[0], str(node))
            self.assertTrue(argv[1].endswith("cli"))
            self.assertEqual(argv[-1], "你好")

    def test_multiline_argument_survives(self):
        """这是真正的回归点：多行 system prompt 必须原样进进程。"""
        with tempfile.TemporaryDirectory() as raw:
            tmp = Path(raw)
            shim = self._shim(tmp)
            (tmp / "node.exe").write_text("", encoding="utf-8")
            system = "第一行\n第二行\n第三行"
            with patch.object(cli_agent.os, "name", "nt"):
                argv = cli_agent._wrap(str(shim), ["--append-system-prompt", system])
            self.assertEqual(argv[-1], system)

    def test_unknown_shim_falls_back_and_folds_newlines(self):
        """看不出 node 入口时才退回 cmd；这时换行会被折掉（cmd 只认单行）。"""
        with tempfile.TemporaryDirectory() as raw:
            shim = self._shim(Path(raw), with_entry=False)
            with patch.object(cli_agent.os, "name", "nt"):
                argv = cli_agent._wrap(str(shim), ["--append-system-prompt", "一\n二"])
            self.assertEqual(argv[:2], ["cmd.exe", "/c"])
            self.assertNotIn("\n", argv[-1])
            self.assertIn("一 二", argv[-1])

    def test_forward_slash_path_is_normalized(self):
        """which 可能回正斜杠；cmd 把 / 当开关，混合分隔符会「找不到文件」。"""
        with tempfile.TemporaryDirectory() as raw:
            mixed = os.path.join(raw, "codebuddy.cmd").replace(os.sep, "/")
            with patch.object(cli_agent.shutil, "which", return_value=mixed):
                got = cli_agent.exe_path({})
            self.assertEqual(got, os.path.normpath(mixed))

    def test_non_utf8_stderr_is_decoded(self):
        """中文 Windows 的 cmd 报错是 GBK，只按 UTF-8 解会变成一串乱码。"""
        raw = "系统找不到指定的文件。".encode("gbk")
        self.assertIn("找不到指定的文件", cli_agent._decode(raw))


class FrontendPrewarmTests(unittest.TestCase):
    """前端换助手/换模型必须重触发预热（2026-12-12 现场）。

    warm key 含 model 与 session：测试/预热/对话各起一个进程，各约 230MB；
    用户在下拉里换了模型还沿用打开面板时的旧签名的话，对话那条就是冷启动。
    这里做机械扫描：两个切换入口的处理器里都要出现 prewarm() 调用。
    """

    def _js(self) -> str:
        root = Path(__file__).resolve().parent.parent
        return (root / "static/js/global-agent.js").read_text(encoding="utf-8")

    def test_model_change_retriggers_prewarm(self):
        js = self._js()
        handler = js[js.index("el.model.addEventListener('change'"):
                     js.index("el.search.addEventListener")]
        self.assertIn("prewarm()", handler, "换模型后没有补预热：下一轮是冷启动")

    def test_agent_switch_retriggers_prewarm(self):
        js = self._js()
        tail = js[js.index("function switchAgent"):
                  js.index("function renderThreads")]
        self.assertIn("prewarm()", tail, "换助手后没有补预热")


if __name__ == "__main__":
    unittest.main()
