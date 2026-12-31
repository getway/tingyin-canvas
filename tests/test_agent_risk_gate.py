# -*- coding: utf-8 -*-
"""AI 助手删除 / 大批量修改授权门（2026-12-25 用户口径）。

口径：删除任意数量、大批量修改（影响 >5 个已有节点）每次当场授权，
权限模式（automatic/full/autoRun）与「本会话允许」都不许绕过；
拆批累计同样拦。画布工具在前端拦截（probe_agent_risk_gate.js 实测判定逻辑），
服务端删除类工具（task_cancel）在后端 _gate_write 拦截，这里测后端那一半
+ 协议文案 + 前端接线存在性。
"""
from __future__ import annotations

import asyncio
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app import agent_approval as approval  # noqa: E402
from app.agent_protocol import protocol_doc  # noqa: E402
from app.agent_providers.openai_http import _gate_write  # noqa: E402


async def collect_gate(name, args, permission):
    frames = []
    async for ok, frame in _gate_write(name, args, "agent-x", permission):
        frames.append((ok, frame))
    return frames


class ServerDeleteGateTest(unittest.TestCase):
    def setUp(self):
        approval.reset_for_test()

    def test_task_cancel_gated_in_every_mode(self):
        """automatic/full/不传 permission，取消任务都要先出授权卡并挂起。"""
        for permission in ({"mode": "automatic"}, {"mode": "full"}, None):
            approval.reset_for_test()

            async def run():
                gen = _gate_write("task_cancel", {"task_id": "t1"},
                                  "agent-x", permission)
                ok, frame = await gen.__anext__()
                self.assertFalse(ok, "第一帧必须是挂起的授权请求")
                self.assertIn("approval_request", frame)
                self.assertIn('"risk": "delete"', frame.replace("'", '"'))
                # 用户拒绝 -> 不放行
                import json
                import re
                rid = re.search(r'"requestId":\s*"(ap-[0-9a-f]+)"', frame).group(1)
                approval.decide(rid, "decline")
                ok2, frame2 = await gen.__anext__()
                self.assertFalse(ok2)
                self.assertIn("approval_resolved", frame2)
                await gen.aclose()

            asyncio.run(run())

    def test_task_cancel_session_grant_never_bypasses(self):
        """点了「本会话允许」也不能让下一次删除免确认。"""
        approval.grant("agent-x", "task_cancel")

        async def run():
            gen = _gate_write("task_cancel", {"task_id": "t2"},
                              "agent-x", {"mode": "full"})
            ok, frame = await gen.__anext__()
            self.assertFalse(ok)
            self.assertIn("approval_request", frame)
            await gen.aclose()

        asyncio.run(run())
        # decide 层也不记删除类的会话白名单
        pending = approval.new_request("agent-x", "task_cancel")
        approval.decide(pending.request_id, "acceptForSession")
        approval.reset_for_test()
        pending = approval.new_request("agent-x", "task_cancel")
        approval.decide(pending.request_id, "acceptForSession")
        self.assertFalse(
            approval._scope_key("agent-x", "task_cancel") in approval._GRANTS)

    def test_normal_write_still_mode_gated(self):
        """普通写工具维持原口径：request 拦、automatic 放行。"""
        frames = asyncio.run(collect_gate(
            "generation_submit", {}, {"mode": "automatic"}))
        self.assertEqual(frames, [(True, None)])


class ProtocolAndFrontendWiringTest(unittest.TestCase):
    def test_protocol_tells_model_not_to_split_or_retry(self):
        for native in (True, False):
            doc = protocol_doc(
                {"node.delete": "delete", "node.set_params": "write"},
                native=native)
            self.assertIn("删除与大批量修改需用户授权", doc)
            self.assertIn("超过 5 个", doc)

    def test_frontends_have_risk_gate(self):
        canvas = (ROOT / "static/js/canvas-agent.js").read_text(encoding="utf-8")
        self.assertIn("function gateSteps", canvas)
        self.assertIn("step.risk && !step.authorized", canvas,
                      "执行前硬门不能丢：误标 pending 的删除步不许跑")
        global_agent = (ROOT / "static/js/global-agent.js").read_text(encoding="utf-8")
        self.assertIn("function batchRisk", global_agent)
        self.assertIn("local-accept", global_agent)
        self.assertIn("noSession", global_agent,
                      "删除类授权卡不许出现本会话允许")


if __name__ == "__main__":
    unittest.main()
