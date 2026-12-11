# -*- coding: utf-8 -*-
"""用真实子进程验证「多行参数不被截断」这条契约。

为什么要单开一个进程级用例：`test_cli_agent.NpmShimTests` 只证明 `_wrap` **选择**了
node 入口，证明不了进程真的收到了完整参数。这里造一个假 CLI（node 脚本 + npm 风格的
.cmd 壳），跑一次 `cli_agent.stream`，再把进程实际收到的 argv 读回来对账。

背景（2026-12-09 实测）：以前直接 `cmd.exe /c <shim>`，cmd 在换行处断行，
多行的 `--append-system-prompt` 被截成第一行，后面的用户 prompt 整条丢失。
没有 node 或不是 Windows 时跳过——这层壳只在 Windows 上存在。
"""
from __future__ import annotations

import asyncio
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app.agent_providers import cli_agent  # noqa: E402

NODE = shutil.which("node")
REASON = "只有 Windows + 已装 node 才能验 npm shim（当前环境不满足）"


@unittest.skipUnless(os.name == "nt" and NODE, REASON)
class CliAgentProcessTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.src = self.tmp / "node_modules" / "pkg" / "bin" / "cli.js"
        self.src.parent.mkdir(parents=True)
        self.argv_out = self.tmp / "argv.json"
        # 桩：把收到的 argv 落盘，再回一句固定正文
        self.src.write_text(
            "const fs=require('fs');\n"
            "fs.writeFileSync(%s, JSON.stringify(process.argv.slice(2)), 'utf8');\n"
            "process.stdout.write('多行参数收到了');\n"
            % json.dumps(str(self.argv_out)), encoding="utf-8")
        self.shim = self.tmp / "codebuddy.cmd"
        self.shim.write_text('@ECHO off\n"%s" "%s" %%*\n'
                             % (NODE, self.src), encoding="utf-8")

    def tearDown(self):
        self._tmp.cleanup()

    def _run(self, agent, message="改竖屏"):
        """这里验的是**一次性进程**那条路径的 argv（shim 桩只会打正文、不会 stream-json）。

        常驻路径的 argv 与协议由 `test_cli_session` 覆盖，两条路径各有各的桩，
        否则这个桩要同时扮演两种 CLI 才能跑，反而什么都验不清。
        """
        async def collect():
            with patch.object(cli_agent, "warm_enabled", return_value=False):
                return "".join([c async for c in
                                cli_agent.stream(agent, message, [], "", "画布有 3 个节点")])
        return asyncio.run(collect())

    def test_multiline_system_prompt_reaches_process(self):
        got = self._run({"id": "t", "exec": str(self.shim),
                         "system_prompt": "第一行角色\n第二行规则\n第三行规则"})
        self.assertIn("多行参数收到了", got)
        argv = json.loads(self.argv_out.read_text(encoding="utf-8"))
        system = argv[argv.index("--append-system-prompt") + 1]
        for line in ("第一行角色", "第二行规则", "第三行规则"):
            self.assertIn(line, system)
        self.assertEqual(argv[-1].splitlines()[-1], "用户：改竖屏")

    def test_user_prompt_with_quotes_and_backslashes(self):
        """cmd 的引号规则会吃掉这些字符，所以参数必须不经 cmd。"""
        tough = '把「标题」改成 C:\\画布\\a.png，别动 3 号节点'
        self._run({"id": "t", "exec": str(self.shim)}, tough)
        argv = json.loads(self.argv_out.read_text(encoding="utf-8"))
        self.assertIn(tough, argv[-1])

    def test_real_cli_is_found_without_cmd_when_installed(self):
        """本机装了真 CLI 时，入口必须是 node 而不是 .cmd（回归用，装没装都能跑）。"""
        found = shutil.which("codebuddy.cmd") or shutil.which("codebuddy")
        if not found or not str(found).lower().endswith(".cmd"):
            self.skipTest("本机没有 npm 装的 CLI")
        wrapped = cli_agent._wrap(os.path.normpath(found), ["-p", "x"])
        self.assertNotIn("cmd.exe", wrapped[0].lower())


if __name__ == "__main__":
    unittest.main()
