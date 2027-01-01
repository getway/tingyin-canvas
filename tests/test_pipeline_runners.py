# -*- coding: utf-8 -*-
"""流水线执行器（app/pipeline_runners.py）。

重点不在「模型回了什么」，而在**喂给模型的是什么**：

* 技能正文没拼进去，这一步就退化成「照步骤名瞎猜」；
* 上游产物截断方向反了，分镜拿不到紧邻的资产清单，开始自己编角色；
* 纯文本任务忘关 native_tools，模型会顺手去建节点改画布。

这三条都不会报错，只会让结果看起来「差不多但不对」，所以逐条钉住。
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

# 测试绝不碰用户数据：用户机器上 SIMPLE_HOME 通常指向真实数据根，「没设才设」等于没隔离。
os.environ["SIMPLE_HOME"] = tempfile.mkdtemp(prefix="libtvs-runners-")
os.environ["SIMPLE_DATA_DIR"] = str(Path(os.environ["SIMPLE_HOME"]) / "data")

from app import agent_pipelines as ap  # noqa: E402
from app import pipeline_runners as pru  # noqa: E402
from app import pipeline_runs as pr  # noqa: E402


def _run_with(steps: list[dict], source: str = "") -> dict:
    return {"id": "run_x", "source": source, "steps": steps}


def _step(sid: str, **kw) -> dict:
    row = {"id": sid, "name": f"步骤{sid}", "skill": "", "params": {}, "artifacts": None}
    row.update(kw)
    return row


class ComposeTests(unittest.TestCase):
    def setUp(self):
        self.home = Path(os.environ["SIMPLE_HOME"])
        self.home.mkdir(parents=True, exist_ok=True)
        if ap.path().is_file():
            ap.path().unlink()
        ap.reset()
        ap.upsert_skill({"id": "asset-extract", "name": "资产提取",
                         "prompt": "逐条给出角色、场景、道具；拿不准的标待定。"})

    def test_skill_prompt_is_included(self):
        run = _run_with([_step("s1", skill="asset-extract")], source="一个雨夜。")
        text = pru._compose(run["steps"][0], run)
        self.assertIn("逐条给出角色、场景、道具", text, "技能正文没进上下文")
        self.assertIn("一个雨夜", text)
        self.assertIn("不要复述任务要求", text)

    def test_params_are_included(self):
        run = _run_with([_step("s1", params={"画幅": "9:16"})])
        text = pru._compose(run["steps"][0], run)
        self.assertIn("9:16", text)

    def test_upstream_artifacts_included(self):
        run = _run_with([
            _step("s1", artifacts={"text": "角色：阿禾"}),
            _step("s2"),
        ])
        text = pru._compose(run["steps"][1], run)
        self.assertIn("角色：阿禾", text)

    def test_only_upstream_not_downstream(self):
        run = _run_with([
            _step("s1", artifacts={"text": "上游内容"}),
            _step("s2", artifacts={"text": "下游内容"}),
        ])
        text = pru._compose(run["steps"][0], run)
        self.assertNotIn("下游内容", text, "把下游产物喂给上游会形成自证循环")

    def test_nearest_upstream_survives_truncation(self):
        run = _run_with([
            _step("s1", name="最早", artifacts={"text": "A" * pru.UPSTREAM_ONE}),
            _step("s2", name="中间", artifacts={"text": "B" * pru.UPSTREAM_ONE}),
            _step("s3", name="紧邻上游", artifacts={"text": "C" * pru.UPSTREAM_ONE}),
            _step("s4"),
        ])
        # 预算只放得下一份：必须留下紧邻的那份，否则分镜拿不到刚出的资产清单
        with mock.patch.object(pru, "UPSTREAM_TOTAL", pru.UPSTREAM_ONE + 200):
            text = pru._compose(run["steps"][3], run)
        self.assertIn("紧邻上游", text)
        self.assertIn("C" * 50, text)
        self.assertNotIn("A" * 50, text)
        self.assertNotIn("B" * 50, text)

    def test_truncated_artifact_is_cut(self):
        run = _run_with([
            _step("s1", artifacts={"text": "长" * (pru.UPSTREAM_ONE * 2)}),
            _step("s2"),
        ])
        text = pru._compose(run["steps"][1], run)
        self.assertLess(len(text), pru.UPSTREAM_ONE + 2000, "单份产物没被截断")

    def test_skill_pack_rule_injected_in_compose(self):
        fake_page = {"path": "demo/SKILL.md", "content": "铁律：每镜最多两人。", "complete": True}
        with mock.patch.object(pru.skill_packs, "read_page", return_value=fake_page):
            run = _run_with([_step("s1", skill_pack={"pack": "demo", "path": "demo/SKILL.md"})])
            text = pru._compose(run["steps"][0], run)
        self.assertIn("【技能包权威规则：demo/demo/SKILL.md】", text)
        self.assertIn("铁律：每镜最多两人。", text)

    def test_missing_skill_pack_degrades_gracefully(self):
        with mock.patch.object(pru.skill_packs, "read_page",
                               side_effect=pru.skill_packs.PackError("没有这个技能包", 404)):
            run = _run_with([_step("s1", skill_pack={"pack": "gone", "path": "gone/SKILL.md"})])
            text = pru._compose(run["steps"][0], run)
        self.assertIn("【本步任务", text)


class PickAgentTests(unittest.TestCase):
    def test_no_agent_configured_says_how_to_fix(self):
        with mock.patch("app.agent_store.list_agents", return_value=[]):
            with self.assertRaises(pr.PipelineError) as ctx:
                pru._pick_agent("", "")
        self.assertIn("模型接入", str(ctx.exception), "要告诉用户去哪儿配，而不是只说失败")


class RunTextTests(unittest.TestCase):
    def setUp(self):
        self.home = Path(os.environ["SIMPLE_HOME"])
        self.home.mkdir(parents=True, exist_ok=True)
        if ap.path().is_file():
            ap.path().unlink()
        ap.reset()

    def _fake_stream(self, seen: list[dict]):
        async def gen(agent, message, history=None, model="", context="",
                     permission=None, images=None):
            seen.append({"agent": agent, "message": message, "model": model})
            yield "第一段"
            yield "第二段"
        return gen

    def test_collects_chunks_and_reports_engine(self):
        seen: list[dict] = []
        agent = {"id": "a1", "models": ["deepseek-chat"], "enabled": True}
        with mock.patch.object(pru, "_pick_agent", return_value=(agent, "deepseek-chat")), \
                mock.patch.object(pru.providers, "stream", self._fake_stream(seen)):
            out = pru.run_text(_step("s1"), _run_with([_step("s1")], source="剧本"))
        self.assertEqual(out["text"], "第一段第二段")
        self.assertEqual(out["provider"], "a1")
        self.assertEqual(out["model"], "deepseek-chat")
        self.assertEqual(out["chars"], 6)
        self.assertIs(seen[0]["agent"].get("native_tools"), False,
                      "纯文本任务必须关掉工具调用")

    def test_empty_reply_is_an_error(self):
        async def empty(agent, message, history=None, model="", context="",
                        permission=None, images=None):
            if False:
                yield ""
        agent = {"id": "a1", "models": ["m"], "enabled": True}
        with mock.patch.object(pru, "_pick_agent", return_value=(agent, "m")), \
                mock.patch.object(pru.providers, "stream", empty):
            with self.assertRaises(pr.PipelineError):
                pru.run_text(_step("s1"), _run_with([_step("s1")]))

    def test_provider_error_is_wrapped(self):
        async def boom(agent, message, history=None, model="", context="",
                       permission=None, images=None):
            raise pru.providers.ProviderError("连接被拒")
            yield ""
        agent = {"id": "a1", "models": ["m"], "enabled": True}
        with mock.patch.object(pru, "_pick_agent", return_value=(agent, "m")), \
                mock.patch.object(pru.providers, "stream", boom):
            with self.assertRaises(pr.PipelineError) as ctx:
                pru.run_text(_step("s1"), _run_with([_step("s1")]))
        self.assertIn("连接被拒", str(ctx.exception))

    def test_stream_is_emitted_while_running(self):
        """过程要「边跑边吐」，不是跑完一次性写。

        用户盯着的是几十秒的等待：中途什么都看不到，他就分不清模型在正常写、
        在复读要求、还是卡死了。这条用例钉住三件事：
        增量被切成了多段（不是一整块）、拼起来等于全文、末尾的字数与返回值一致。
        """
        pieces = ["第%d段正文在这里。" % i for i in range(40)]     # 约 400 字，够切几段
        full = "".join(pieces)

        async def gen(agent, message, history=None, model="", context="",
                      permission=None, images=None):
            for piece in pieces:
                yield piece

        rid = "run_tr000111222333"
        path = pr.trace_path(rid)
        if path.is_file():
            path.unlink()
        agent = {"id": "a1", "models": ["m"], "enabled": True}
        run = {"id": rid, "source": "剧本", "steps": [_step("s1")]}
        try:
            with mock.patch.object(pru, "_pick_agent", return_value=(agent, "m")), \
                    mock.patch.object(pru.providers, "stream", gen):
                out = pru.run_text(_step("s1"), run)
            rows = [json.loads(line) for line in
                    path.read_text(encoding="utf-8").splitlines() if line.strip()]
        finally:
            if path.is_file():
                path.unlink()

        deltas = [r for r in rows if r["kind"] == "delta"]
        self.assertGreater(len(deltas), 1, "整段只吐了一次，面板上就是「卡住然后突然全出来」")
        self.assertEqual("".join(r["text"] for r in deltas), full,
                         "增量拼起来不等于全文：中间丢了几段")
        self.assertEqual(deltas[-1]["data"]["chars"], len(full),
                         "进度字数不对，面板显示的字符数会一直偏小")
        self.assertTrue([r for r in rows if r["kind"] == "stage"], "没有阶段说明，看不出送给谁")
        self.assertEqual(out["chars"], len(full))
        self.assertTrue(all(r.get("step") == "s1" for r in deltas),
                        "过程没标步骤，面板分不清是哪一步在说话")


class InstallTests(unittest.TestCase):
    def test_install_registers_all_pipeline_runners_including_compose(self):
        """文本、图像、视频、音频与合成（ffmpeg 自动拼接）均已接入执行器。"""
        saved = dict(pr.RUNNERS)
        try:
            pr.RUNNERS.clear()
            pru.install()
            self.assertEqual(pr.registered_kinds(), ["audio", "compose", "image", "text", "video"])
        finally:
            pr.RUNNERS.clear()
            pr.RUNNERS.update(saved)


class ComposeRunnerTests(unittest.TestCase):
    def test_compose_single_clip_and_missing_upstream_error(self):
        with self.assertRaises(pr.PipelineError) as ctx:
            pru.run_compose(_step("compose", kind="compose"), _run_with([_step("compose", kind="compose")]))
        self.assertIn("没有可用视频产物", str(ctx.exception))

        out_dir = pru.config.OUTPUT_DIR
        out_dir.mkdir(parents=True, exist_ok=True)
        clip = out_dir / "unit_clip_1.mp4"
        clip.write_bytes(b"fake-mp4-bytes")
        try:
            run = _run_with([
                _step("shot", kind="video", artifacts={"items": [{"url": "/assets/output/unit_clip_1.mp4", "kind": "video"}]}),
                _step("compose", kind="compose"),
            ])
            res = pru.run_compose(run["steps"][1], run)
            self.assertEqual(res["count"], 1)
            self.assertEqual(res["sources"], 1)
            self.assertTrue(res["urls"][0].startswith("/assets/output/compose_"))
            dst = pru._asset_path(res["urls"][0])
            self.assertIsNotNone(dst)
            self.assertTrue(dst.is_file())
            if dst and dst.is_file():
                dst.unlink()
        finally:
            if clip.is_file():
                clip.unlink()

    def test_run_text_defaults_thinking_off_and_respects_override(self):
        seen: list[dict] = []

        async def gen(agent, message, history=None, model="", context="",
                      permission=None, images=None):
            seen.append({"thinking": agent.get("thinking"), "max_tokens": agent.get("max_tokens")})
            yield "ok"

        agent = {"id": "a1", "models": ["deepseek-flash"], "enabled": True}
        with mock.patch.object(pru, "_pick_agent", return_value=(agent, "deepseek-flash")), \
                mock.patch.object(pru.providers, "stream", gen):
            pru.run_text(_step("s1"), _run_with([_step("s1")], source="短剧本"))
            pru.run_text(_step("s2", params={"thinking": "auto"}), _run_with([_step("s2")], source="短剧本"))
        self.assertEqual(seen[0]["thinking"], "off")
        self.assertEqual(seen[0]["max_tokens"], 16384)
        self.assertEqual(seen[1]["thinking"], "auto")


if __name__ == "__main__":
    unittest.main()
