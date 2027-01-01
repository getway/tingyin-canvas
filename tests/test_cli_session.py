# -*- coding: utf-8 -*-
"""常驻会话进程：复用、排队、崩溃重建、超时、回收，以及它接进 provider 的方式。

为什么值得有这些用例（2026-12-09 实测）：每轮新起进程要付 3.8s 固定开销，
工具循环每回传一步再付一次（3 步 ≈ 40s）；改成常驻后同进程第二轮 1.72s。
省下来的时间全靠「进程真的被复用」这一条，所以这里锁的就是它。
"""
import asyncio
import os
import re
import sys
import time
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.agent_providers import cli_agent, cli_session, cli_warm  # noqa: E402


def _diag_recent():
    from app import diag
    return diag.recent(50)

STUB = str(Path(__file__).resolve().parent / "fixtures" / "cli_stream_stub.py")
STREAM_ARGV = [sys.executable, "-u", STUB, "--input-format", "stream-json",
               "--output-format", "stream-json"]
# 带增量的形态：用例据它验证「逐字出现」与「没增量就退回收尾结果」两条路。
PARTIAL_ARGV = STREAM_ARGV + ["--include-partial-messages"]
PRINT_ARGV = [sys.executable, "-u", STUB, "-p"]
AGENT = {"id": "cli-test", "type": "cli-agent", "exec": "", "models": []}


def pid_of(text: str) -> int:
    """从 stub 的正文里取 pid（没有就 0）。"""
    hit = re.search(r"pid=(\d+)", text)
    return int(hit.group(1)) if hit else 0


async def collect(agent, message, history=None, model="", context="", session=""):
    return "".join([chunk async for chunk in
                    cli_agent.stream(agent, message, history, model, context, session)])


class SessionPoolTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        # 本机没装 codebuddy 时 stream 里的 exe_path 会先报错；用例测的是常驻
        # 会话逻辑，exe 探活 mock 掉（warm_command 本就被 mock 成 stub）。
        patcher = patch.object(cli_agent, "exe_path", return_value="/fake/codebuddy")
        patcher.start()
        self.addCleanup(patcher.stop)
        await cli_session.close_all()

    async def asyncTearDown(self):
        await cli_session.close_all()

    async def acquire(self, key, argv=None):
        return await cli_session.acquire(key, argv or STREAM_ARGV, os.environ.copy())

    async def test_same_key_reuses_process(self):
        first = await self.acquire("a")
        one = await first.turn("第一轮")
        second = await self.acquire("a")
        two = await second.turn("第二轮")
        self.assertIs(first, second)
        self.assertEqual(pid_of(one["result"]), pid_of(two["result"]))
        self.assertIn("turn=2", two["result"])      # 同一个进程里已经是第二轮

    async def test_different_key_gets_its_own_process(self):
        left = await self.acquire("a")
        right = await self.acquire("b")
        one = await left.turn("hi")
        other = await right.turn("hi")
        self.assertNotEqual(pid_of(one["result"]), pid_of(other["result"]))
        self.assertIn("turn=1", other["result"])

    async def test_is_new_only_before_first_turn(self):
        box = await self.acquire("a")
        self.assertTrue(box.is_new)
        await box.turn("hi")
        self.assertFalse(box.is_new)
        self.assertEqual(box.turns, 1)

    async def test_crash_drops_the_session(self):
        box = await self.acquire("a")
        with self.assertRaises(cli_session.SessionGone):
            await box.turn("!crash")
        self.assertEqual([row["key"] for row in cli_session.stats()], [])
        again = await self.acquire("a")
        self.assertTrue(again.is_new)               # 新进程 = 新会话，要补历史
        self.assertNotEqual(again.pid, box.pid)

    async def test_timeout_drops_the_session(self):
        box = await self.acquire("a")
        with self.assertRaises(cli_session.SessionTimeout):
            await box.turn("!sleep 3", 0.4)
        # 超时那轮的 result 还压在管道里，不能再给下一轮用 —— 必须自己退池
        self.assertEqual([row["key"] for row in cli_session.stats()], [])

    async def test_turns_on_one_session_are_serialized(self):
        box = await self.acquire("a")
        rows = await asyncio.gather(box.turn("一"), box.turn("二"), box.turn("三"))
        turns = [int(re.search(r"turn=(\d+)", row["result"]).group(1)) for row in rows]
        self.assertEqual(turns, [1, 2, 3])          # 排队，不交叉
        self.assertEqual(len({pid_of(row["result"]) for row in rows}), 1)

    async def test_idle_sweep_kills(self):
        with patch.object(cli_session, "IDLE_TTL", 0.01):
            box = await self.acquire("a")
            await box.turn("hi")
            await asyncio.sleep(0.05)
            await self.acquire("b")                 # 任何一次 acquire 都会顺带清扫
        self.assertNotIn("a", [row["key"] for row in cli_session.stats()])

    async def test_max_sessions_evicts_oldest(self):
        with patch.object(cli_session, "MAX_SESSIONS", 2):
            first = await self.acquire("k1")
            await first.turn("hi")
            second = await self.acquire("k2")
            await second.turn("hi")
            await asyncio.sleep(0.02)
            third = await self.acquire("k3")
            await third.turn("hi")
        keys = [row["key"] for row in cli_session.stats()]
        self.assertEqual(len(keys), 2)
        self.assertNotIn("k1", keys)


class WarmStreamTests(unittest.IsolatedAsyncioTestCase):
    """`cli_agent.stream` 走常驻路径时，对上层必须与老路径同形：只有正文块。"""

    async def asyncSetUp(self):
        # 本机没装 codebuddy 时 stream 里的 exe_path 会先报错；用例测的是常驻
        # 会话逻辑，exe 探活 mock 掉（warm_command 本就被 mock 成 stub）。
        patcher = patch.object(cli_agent, "exe_path", return_value="/fake/codebuddy")
        patcher.start()
        self.addCleanup(patcher.stop)
        await cli_session.close_all()

    async def asyncTearDown(self):
        await cli_session.close_all()

    async def test_second_turn_reuses_process_through_stream(self):
        with patch.object(cli_agent, "warm_command", return_value=STREAM_ARGV), \
                patch.object(cli_agent, "warm_enabled", return_value=True):
            one = await collect(AGENT, "你好", session="canvasA")
            two = await collect(AGENT, "再来", session="canvasA")
            other = await collect(AGENT, "别的画布", session="canvasB")
        self.assertIn("turn=1", one)
        self.assertIn("turn=2", two)                # 同一画布第二轮
        self.assertEqual(pid_of(one), pid_of(two))
        self.assertNotEqual(pid_of(one), pid_of(other))

    async def test_history_only_on_first_turn(self):
        with patch.object(cli_agent, "warm_command", return_value=STREAM_ARGV), \
                patch.object(cli_agent, "warm_enabled", return_value=True):
            first = await collect(AGENT, "第二句", [{"role": "user", "content": "第一句"}],
                                  session="c")
            second = await collect(AGENT, "第三句", [{"role": "user", "content": "第一句"}],
                                   session="c")
        self.assertIn("第一句", first)                # 首轮补历史
        self.assertNotIn("第一句", second)             # 之后不再重喂（进程自己记着）

    async def test_context_goes_in_user_message_every_turn(self):
        with patch.object(cli_agent, "warm_command", return_value=STREAM_ARGV), \
                patch.object(cli_agent, "warm_enabled", return_value=True):
            first = await collect(AGENT, "看图", context="画布有 3 个节点", session="c")
            second = await collect(AGENT, "再看", context="画布有 4 个节点", session="c")
        self.assertIn("3 个节点", first)
        self.assertIn("4 个节点", second)

    async def test_crash_retries_once_and_resends_history(self):
        """进程半路死了：重试一次，且重建出的新进程必须补历史（它自己没上下文）。"""
        original = cli_session.Session.turn_stream
        seen = []

        async def flaky(self, text, timeout=300.0):
            seen.append(text)
            if len(seen) == 1:
                raise cli_session.SessionGone("第一轮的进程跑了")
            async for item in original(self, text, timeout):
                yield item

        with patch.object(cli_agent, "warm_command", return_value=STREAM_ARGV), \
                patch.object(cli_agent, "warm_enabled", return_value=True), \
                patch.object(cli_session.Session, "turn_stream", flaky):
            text = await collect(AGENT, "你好", [{"role": "user", "content": "往事"}],
                                 session="c")
        self.assertIn("turn=1", text)               # 新进程的第一轮
        self.assertIn("往事", seen[0])
        self.assertIn("往事", seen[1])               # 重建后补了历史

    async def test_error_event_becomes_provider_error(self):
        with patch.object(cli_agent, "warm_command", return_value=STREAM_ARGV), \
                patch.object(cli_agent, "warm_enabled", return_value=True):
            with self.assertRaises(cli_agent.ProviderError) as ctx:
                await collect(AGENT, "!error", session="c")
        self.assertIn("模型不可用", str(ctx.exception))

    async def test_native_tool_permission_request_is_denied_not_waited(self):
        """CLI 发 control_request（can_use_tool）时必须回拒绝并继续拿正文（2026-12-12）。

        现场：模型走了原生 Bash 分支，CLI 挂起等授权、桥接层等 result，互锁到
        300 秒超时，用户面前只有「正在处理…」。兜底行为：回 ``denied`` 回包 →
        CLI 的工具循环往下走 → 正文照常返回，整轮不挂。
        """
        with patch.object(cli_agent, "warm_command", return_value=PARTIAL_ARGV), \
                patch.object(cli_agent, "warm_enabled", return_value=True):
            text = await collect(AGENT, "查一下状态 !perm", session="perm1")
        self.assertIn("denied=denied", text)          # stub 收到了拒绝回包并继续
        # 回绝必须带原因：模型在工具结果里要能读到「为什么被拒、该走哪条路」。
        self.assertIn(cli_session.DENY_MESSAGE.split("：")[0], cli_session.DENY_MESSAGE)
        # 会话没被兜底逻辑弄坏：同一进程还能接着跑下一轮
        second = await collect(AGENT, "再来一句", session="perm1")
        self.assertIn("turn=2", second)

    async def test_permission_denial_is_recorded_in_diag(self):
        import json as _json
        with patch.object(cli_agent, "warm_command", return_value=STREAM_ARGV), \
                patch.object(cli_agent, "warm_enabled", return_value=True):
            await collect(AGENT, "!perm", session="perm2")
        notes = [n for n in _diag_recent() if n.get("where") == "agents.cli_control_denied"]
        self.assertTrue(notes, "拒绝授权必须留 diag 记录（否则无从发现还有路径在发工具定义）")
        self.assertIn("Bash", notes[-1].get("detail") or "")

    async def test_timeout_maps_to_provider_error_and_drops(self):
        with patch.object(cli_agent, "warm_command", return_value=STREAM_ARGV), \
                patch.object(cli_agent, "warm_enabled", return_value=True), \
                patch.object(cli_agent, "CLI_TIMEOUT", 0.4):
            with self.assertRaises(cli_agent.ProviderError) as ctx:
                await collect(AGENT, "!sleep 3", session="c")
        self.assertIn("超时", str(ctx.exception))
        self.assertEqual(cli_session.stats(), [])       # 卡住的进程被摘掉

    async def test_env_switch_falls_back_to_oneshot(self):
        with patch.object(cli_agent, "warm_enabled", return_value=False), \
                patch.object(cli_agent, "command", return_value=PRINT_ARGV + ["你好"]):
            text = await collect(AGENT, "你好")
        self.assertIn("echo=你好", text)


class PartialStreamTests(unittest.IsolatedAsyncioTestCase):
    """增量输出：决定「用户看到的是逐字出现，还是憋到最后整段砸下来」。"""

    async def asyncSetUp(self):
        # 本机没装 codebuddy 时 stream 里的 exe_path 会先报错；用例测的是常驻
        # 会话逻辑，exe 探活 mock 掉（warm_command 本就被 mock 成 stub）。
        patcher = patch.object(cli_agent, "exe_path", return_value="/fake/codebuddy")
        patcher.start()
        self.addCleanup(patcher.stop)
        await cli_session.close_all()

    async def asyncTearDown(self):
        await cli_session.close_all()

    async def test_deltas_arrive_in_pieces_and_add_up_to_the_answer(self):
        with patch.object(cli_agent, "warm_command", return_value=PARTIAL_ARGV), \
                patch.object(cli_agent, "warm_enabled", return_value=True):
            chunks = [c async for c in cli_agent.stream(AGENT, "你好", [], "", "", "p")]
        self.assertGreater(len(chunks), 1)              # 不是一整段
        body = "".join(chunks)
        self.assertIn("echo=用户：你好", body)
        self.assertNotIn("内部草稿", body)               # 思考块不能混进正文
        self.assertEqual(body.count("pid="), 1)         # 也没有把结果再补一遍

    async def test_missing_deltas_fall_back_to_result(self):
        """模型不吐增量时（老 stub 形态）仍要拿到完整正文，且不重复。"""
        with patch.object(cli_agent, "warm_command", return_value=STREAM_ARGV), \
                patch.object(cli_agent, "warm_enabled", return_value=True):
            body = await collect(AGENT, "!nodelta", session="p")
        self.assertIn("echo=用户：!nodelta", body)
        self.assertEqual(body.count("pid="), 1)

    def test_tail_only_returns_what_has_not_been_emitted(self):
        self.assertEqual(cli_agent._tail("abcdef", "abc"), "def")
        self.assertEqual(cli_agent._tail("abcdef", ""), "abcdef")
        self.assertEqual(cli_agent._tail("abcdef", "abcdef"), "")
        # 空白处理不一致时按公共前缀补，不整段重发
        self.assertEqual(cli_agent._tail("abcdef", "abcd "), "ef")


class PrewarmTests(unittest.IsolatedAsyncioTestCase):
    """预热：首轮 9.8s → 1.4s。它必须「只把进程跑热」，不能把首轮的历史额度吃掉。"""

    async def asyncSetUp(self):
        # 本机没装 codebuddy 时 stream 里的 exe_path 会先报错；用例测的是常驻
        # 会话逻辑，exe 探活 mock 掉（warm_command 本就被 mock 成 stub）。
        patcher = patch.object(cli_agent, "exe_path", return_value="/fake/codebuddy")
        patcher.start()
        self.addCleanup(patcher.stop)
        await cli_session.close_all()

    async def asyncTearDown(self):
        await cli_session.close_all()

    async def test_prewarm_then_first_message_keeps_history(self):
        with patch.object(cli_agent, "warm_command", return_value=PARTIAL_ARGV), \
                patch.object(cli_agent, "warm_enabled", return_value=True), \
                patch.object(cli_warm, "warm_command", return_value=PARTIAL_ARGV):
            got = await cli_warm.prewarm(AGENT, "", "pw")
            self.assertTrue(got.get("warmed"))
            text = await collect(AGENT, "正式提问", [{"role": "user", "content": "往事"}],
                                 session="pw")
        self.assertIn("往事", text)                      # 预热没吃掉历史
        self.assertIn("turn=2", text)                    # 复用的正是预热出的那个进程

    async def test_prewarm_is_idempotent(self):
        with patch.object(cli_agent, "warm_command", return_value=PARTIAL_ARGV), \
                patch.object(cli_agent, "warm_enabled", return_value=True), \
                patch.object(cli_warm, "warm_command", return_value=PARTIAL_ARGV):
            await cli_warm.prewarm(AGENT, "", "pw")
            again = await cli_warm.prewarm(AGENT, "", "pw")
        self.assertTrue(again.get("ok"))
        self.assertEqual(len(cli_session.stats()), 1)     # 没有为同会话再起一个进程

    async def test_prewarm_disabled_by_env(self):
        with patch.object(cli_warm, "prewarm_enabled", return_value=False):
            got = await cli_warm.prewarm(AGENT, "", "pw")
        self.assertFalse(got.get("ok"))
        self.assertEqual(cli_session.stats(), [])

    async def test_oneshot_empty_output_still_explains_itself(self):
        with patch.object(cli_agent, "warm_enabled", return_value=False), \
                patch.object(cli_agent, "command", return_value=PRINT_ARGV + ["!empty"]):
            with self.assertRaises(cli_agent.ProviderError) as ctx:
                await collect(AGENT, "!empty")
        self.assertIn("没有返回回复", str(ctx.exception))


class WarmCommandTests(unittest.TestCase):
    """纯函数：命令行长什么样、键怎么变、每轮喂什么。"""

    def test_warm_command_reads_stdin_and_pins_system_prompt(self):
        with patch.object(cli_agent, "exe_path", return_value="/fake/cli"):
            argv = cli_agent.warm_command(AGENT)
            with_model = cli_agent.warm_command(AGENT, "glm-5.3")
        self.assertIn("--input-format", argv)
        self.assertEqual(argv[argv.index("--input-format") + 1], "stream-json")
        self.assertIn("--strict-mcp-config", argv)
        system = argv[argv.index("--append-system-prompt") + 1]
        self.assertNotIn("当前画布上下文", system)     # 上下文不钉在进程里
        # 系统提示是最后一项：没有末尾那条一次性 prompt（否则每轮都会重复问同一句）
        self.assertEqual(len(argv), argv.index("--append-system-prompt") + 2)
        self.assertEqual(with_model[with_model.index("--model") + 1], "glm-5.3")

    def test_command_still_carries_context(self):
        with patch.object(cli_agent, "exe_path", return_value="/fake/cli"):
            argv = cli_agent.command(AGENT, "问题", [], "", "画布有 2 个节点")
        self.assertIn("2 个节点", argv[argv.index("--append-system-prompt") + 1])

    def test_key_changes_with_session_model_and_prompt(self):
        with patch.object(cli_agent, "exe_path", return_value="/fake/cli"):
            base = cli_agent.warm_key(AGENT, "m1", "c1")
            self.assertNotEqual(base, cli_agent.warm_key(AGENT, "m1", "c2"))
            self.assertNotEqual(base, cli_agent.warm_key(AGENT, "m2", "c1"))
            other = dict(AGENT, system_prompt="换个角色")
            self.assertNotEqual(base, cli_agent.warm_key(other, "m1", "c1"))

    def test_warm_text_first_vs_later(self):
        history = [{"role": "user", "content": "上一句"}]
        first = cli_agent.warm_text("这一句", history, "上下文", True)
        later = cli_agent.warm_text("这一句", history, "上下文", False)
        self.assertIn("上一句", first)
        self.assertNotIn("上一句", later)
        self.assertIn("上下文", first)
        self.assertIn("上下文", later)                 # 上下文每轮都重贴
        self.assertTrue(later.endswith("这一句"))

    def test_answer_of_ignores_error_events(self):
        self.assertEqual(cli_agent.answer_of({"type": "result", "result": "好"}), "好")
        self.assertEqual(cli_agent.answer_of({"is_error": True, "result": "错了"}), "")
        self.assertEqual(cli_agent.answer_of(None), "")


if __name__ == "__main__":
    unittest.main()
