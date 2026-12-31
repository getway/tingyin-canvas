# -*- coding: utf-8 -*-
"""听音自研全流程技能包（tingyin-director）+ 拆批扇出 + 开跑前预检端到端验证。

覆盖四条闭环：
1. `builtin:tingyin-director` 8 个自研技能严格通过 Agent Skills 标准并标注内置 Apache-2.0；
2. 一键预设 `tingyin-drama-studio` 自动装包并落盘完整 8 步链路；
3. 文本步产出 `tingyin-batch` JSON → 下游图像步自动一对多拆批提交并保留 `P1/P2/P3` 槽位；
4. 视频步开跑前自动执行 `h3_lint` + 槽位齐备性 Preflight：坏稿零调用直接拦截，
   好稿精确按 `ref_slots` 挂载对应上游资产图并跑通完整状态机。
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

_TMP = Path(tempfile.mkdtemp(prefix="tingyin-director-test_"))
unittest.addModuleCleanup(shutil.rmtree, _TMP, True)
os.environ["SIMPLE_HOME"] = str(_TMP)
os.environ["SIMPLE_DATA_DIR"] = str(_TMP / "data")

from app import agent_pipelines as ap  # noqa: E402
from app import pipeline_batch as pb  # noqa: E402
from app import pipeline_presets as pp  # noqa: E402
from app import pipeline_runners as pru  # noqa: E402
from app import pipeline_runs as pr  # noqa: E402
from app import skill_packs as sp  # noqa: E402
from app import skill_standard as std  # noqa: E402

VALID_H3_PROMPT = """subject_definitions:
<Subject 1> from <Picture 1>: a young woman in a pale yellow robe, keeping her face, hair braids, and clothing consistent.
<Subject 2> from <Picture 2>: snowy ferry dock beside a misty river at dawn, keeping the stone steps and wooden pier consistent.

summary:
At dawn beside the snowy ferry dock, the young woman looks toward the misty river and tightens her grip on two golden needles.

retention_analysis:
- <Picture 1>: fully_preserved (face, hairstyle, pale yellow robe).
- <Picture 2>: fully_preserved (snowy stone steps, wooden pier, misty river).

detailed_description:
Warm low dawn sunlight enters from the right across thin river mist while a blurred wooden mooring post sits in the near foreground. The camera stays on the same side throughout; <Subject 1> stands on the left facing the open water on the right.
[Shot 1] Medium shot at eye level, the camera holds still; <Subject 1> (S1) stands beside the wooden pier on the snowy steps of <Subject 2>, both hands holding two thin golden needles resting on her open palm. She speaks softly: <d>[Chinese] 江湖路远，有缘再见。</d> A single tear slips down her cheek as pale morning mist drifts slowly across the pier.
[Shot 2] At 00:04.500, the camera cuts to a close-up at eye level, sliding forward 10 cm over two seconds on a rail; <Subject 1> lowers her gaze to the golden needles resting in her fingers, closes her fist slowly around them, and holds completely still as snow settles on her shoulder.

overall_soundscape:
Gentle river water laps against the wooden pier. Soft winter wind brushes past the dock steps.

non_diegetic_music:
A slow solo guqin note lingers softly over distant strings.
"""


class TingyinDirectorPackTests(unittest.TestCase):
    def setUp(self):
        if sp.root().exists():
            shutil.rmtree(sp.root())
        if ap.path().is_file():
            ap.path().unlink()
        ap.reset()

    def test_pack_passes_agent_skills_standard_and_installs(self):
        src = ROOT / "static" / "skills" / "tingyin-director"
        rows = [(p.relative_to(src).as_posix(), p.read_bytes())
                for p in sorted(src.rglob("*")) if p.is_file()]
        self.assertEqual(std.check_pack(rows), [])

        pack = sp.install_from_dir("builtin:tingyin-director")
        self.assertEqual(pack["id"], "tingyin-director")
        self.assertEqual(len(pack["skills"]), 9)
        names = {s["name"] for s in pack["skills"]}
        self.assertIn("ty-director", names)
        self.assertIn("ty-asset-forge", names)
        self.assertIn("ty-video-compiler", names)
        self.assertIn("ty-critic-review", names)
        self.assertIn("ty-digital-human", names)
        self.assertEqual(pack["attribution"]["origin"], "builtin")
        self.assertEqual(pack["attribution"]["license"], "Apache-2.0")

    def test_all_five_route_presets_present_and_apply(self):
        cats = {p["category"] for p in pp.presets()}
        self.assertEqual(cats, {"drama", "mv", "replica", "digital-human", "assets"})
        for pid in ("tingyin-drama-studio", "tingyin-drama-onetake",
                    "tingyin-mv-flow", "tingyin-motion-replica",
                    "tingyin-digital-human", "tingyin-asset-pack"):
            pipe = pp.apply_preset(pid)
            self.assertEqual(pipe["id"], pid)
            self.assertGreaterEqual(len(pipe["steps"]), 3)

    def test_apply_drama_preset_auto_installs_pack(self):
        pipe = pp.apply_preset("tingyin-drama-studio")
        self.assertEqual(pipe["id"], "tingyin-drama-studio")
        self.assertEqual(len(pipe["steps"]), 8)
        self.assertTrue((sp.root() / "tingyin-director").is_dir())
        assets_step = [s for s in pipe["steps"] if s["id"] == "assets"][0]
        self.assertEqual(assets_step["skill_pack"]["pack"], "tingyin-director")
        shot_step = [s for s in pipe["steps"] if s["id"] == "shot"][0]
        self.assertEqual(shot_step["params"]["refs_from"], "concept")


class BatchAndPreflightTests(unittest.TestCase):
    def setUp(self):
        if sp.root().exists():
            shutil.rmtree(sp.root())
        if ap.path().is_file():
            ap.path().unlink()
        ap.reset()

    def test_extract_batch_picks_latest_block(self):
        text = (
            "初稿：\n```tingyin-batch\n[{\"id\":\"old\",\"prompt\":\"old prompt\"}]\n```\n"
            "审校终稿：\n```tingyin-batch\n"
            "[{\"id\":\"p1\",\"name\":\"主角\",\"slot\":\"P1\",\"aspect\":\"16:9\",\"prompt\":\"clean prompt\"}]\n```"
        )
        items = pb.extract_batch_items(text)
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["id"], "p1")
        self.assertEqual(items[0]["slot"], "P1")
        self.assertEqual(items[0]["aspect"], "16:9")

    def test_image_step_fans_out_batch_and_video_preflight_blocks_bad_h3(self):
        submitted: list[dict] = []

        def fake_submit(payload: dict) -> dict:
            tid = f"t_{len(submitted) + 1:04d}"
            submitted.append(payload)
            return {"id": tid}

        def fake_get(tid: str) -> dict:
            idx = int(tid.split("_")[1])
            kind = "video" if submitted[idx - 1]["model_id"] == "h3-video" else "image"
            return {
                "status": "succeeded",
                "result": {"items": [{"url": f"/assets/output/{tid}.{'mp4' if kind == 'video' else 'png'}",
                                      "kind": kind}]},
            }

        batch_assets = "三清单已完成。\n```tingyin-batch\n" + json.dumps([
            {"id": "p1", "name": "P1 郭襄定妆", "slot": "P1", "aspect": "16:9", "prompt": "guoxiang sheet"},
            {"id": "p2", "name": "P2 杨过定妆", "slot": "P2", "aspect": "16:9", "prompt": "yangguo sheet"},
            {"id": "p3", "name": "P3 渡口空景", "slot": "P3", "aspect": "9:16", "prompt": "ferry dock snow"},
        ], ensure_ascii=False) + "\n```"

        run = {
            "id": "run_batch001122",
            "steps": [
                {"id": "assets", "name": "资产拆解", "kind": "text", "artifacts": {"text": batch_assets}},
                {"id": "concept", "name": "资产出图", "kind": "image", "model": "qwen-img", "params": {}},
                {"id": "critic", "name": "独立评审", "kind": "text", "artifacts": None},
                {"id": "shot", "name": "视频生成", "kind": "video", "model": "h3-video",
                 "params": {"refs_from": "concept"}},
            ],
        }

        with mock.patch.object(pru.gen_api, "submit", side_effect=fake_submit), \
                mock.patch.object(pru.tasks, "get", side_effect=fake_get):
            concept_out = pru.run_generate(run["steps"][1], run)

        self.assertEqual(len(submitted), 3, "应自动拆批提交 3 张资产图")
        self.assertEqual(concept_out["count"], 3)
        self.assertEqual([it["slot"] for it in concept_out["items"]], ["P1", "P2", "P3"])
        self.assertEqual(submitted[0]["params"]["aspect_ratio"], "16:9")
        self.assertEqual(submitted[2]["params"]["aspect_ratio"], "9:16")
        run["steps"][1]["artifacts"] = concept_out

        # 坏 H3 稿（缺字段 + 缺槽位 P9）必须在提交前被 Preflight 拦截，不烧算力
        bad_video_batch = "```tingyin-batch\n" + json.dumps([
            {"id": "g01", "name": "G01 坏稿", "duration": 8, "aspect": "9:16",
             "ref_slots": ["P1", "P9"],
             "prompt": "subject_definitions:\n<Subject 1> from <Picture 1>\n"},
        ], ensure_ascii=False) + "\n```"
        run["steps"][2]["artifacts"] = {"text": bad_video_batch}
        before_calls = len(submitted)
        with mock.patch.object(pru.gen_api, "submit", side_effect=fake_submit), \
                mock.patch.object(pru.tasks, "get", side_effect=fake_get):
            with self.assertRaises(pr.PipelineError) as ctx:
                pru.run_generate(run["steps"][3], run)
        self.assertIn("开跑前预检未通过", str(ctx.exception))
        self.assertIn("P9", str(ctx.exception))
        self.assertEqual(len(submitted), before_calls, "预检失败绝不能提交生成任务")

        # 修复后的合法 H3 稿：通过 h3.lint 预检 + 精确只挂 P1 和 P3（不混入 P2）
        good_video_batch = "评审已通过，无阻断。\n```tingyin-batch\n" + json.dumps([
            {"id": "g01", "name": "G01 渡口话别", "duration": 8, "aspect": "9:16",
             "ref_slots": ["P1", "P3"], "prompt": VALID_H3_PROMPT},
        ], ensure_ascii=False) + "\n```"
        run["steps"][2]["artifacts"] = {"text": good_video_batch}
        with mock.patch.object(pru.gen_api, "submit", side_effect=fake_submit), \
                mock.patch.object(pru.tasks, "get", side_effect=fake_get):
            video_out = pru.run_generate(run["steps"][3], run)

        self.assertEqual(len(submitted), before_calls + 1)
        vid_payload = submitted[-1]
        self.assertEqual(
            vid_payload["refs"]["images"],
            [concept_out["items"][0]["url"], concept_out["items"][2]["url"]],
            "视频步应按 ref_slots=['P1', 'P3'] 精确取对应资产图，跳过 P2",
        )
        self.assertEqual(vid_payload["params"]["duration"], 8.0)
        self.assertEqual(video_out["count"], 1)
        self.assertEqual(video_out["preflight"]["checked"], 1)

    def test_shot_modes_preflight_onetake_lipsync_replica(self):
        # 1) 一镜到底：包含切镜词必须被 Preflight 拦下，单镜连续轨迹放行
        bad_ot = [{"id": "ot1", "name": "长镜", "shot_mode": "one-take",
                   "prompt": "[Shot 1] Wide shot; she walks.\n[Shot 2] At 00:04.000, the camera cuts to close-up."}]
        pre_bad = pb.preflight(bad_ot, "video", {}, [({}, [])])
        self.assertFalse(pre_bad["ok"])
        self.assertTrue(any("一镜到底" in x for x in pre_bad["fails"]))

        good_ot = [{"id": "ot2", "name": "长镜", "shot_mode": "one-take",
                    "prompt": "One continuous tracking shot gliding smoothly beside her along the snow-covered pier."}]
        self.assertTrue(pb.preflight(good_ot, "video", {}, [({}, [])])["ok"])

        # 2) 数字人：支持 A1 音频槽 + P1 人物槽自动分桶；缺音频拦截，齐备放行
        run = {
            "id": "run_dh0001",
            "steps": [
                {"id": "voice", "kind": "audio", "artifacts": {
                    "items": [{"url": "/assets/output/a1.wav", "kind": "audio", "slot": "A1"}]}},
                {"id": "concept", "kind": "image", "artifacts": {
                    "items": [{"url": "/assets/output/p1.png", "kind": "image", "slot": "P1"}]}},
                {"id": "shot", "kind": "video"},
            ],
        }
        buckets, by_slot = pb.slot_map_upstream(run, run["steps"][2], "upstream")
        dh_item = {"id": "dh1", "name": "开场口播", "shot_mode": "lipsync",
                   "ref_slots": ["P1", "A1"], "prompt": "Medium close-up, camera holds still, speaker talks calmly."}
        refs, missing = pb.select_item_refs({}, buckets, by_slot, dh_item)
        self.assertEqual(missing, [])
        self.assertEqual(refs["images"], ["/assets/output/p1.png"])
        self.assertEqual(refs["audios"], ["/assets/output/a1.wav"])
        self.assertTrue(pb.preflight([dh_item], "video", {}, [(refs, missing)])["ok"])
        self.assertFalse(pb.preflight([dh_item], "video", {}, [({"images": ["/assets/output/p1.png"]}, [])])["ok"])

        # 3) 视频复刻：缺源视频拦截，带 V1 视频槽放行
        rep_item = {"id": "r1", "name": "复刻", "shot_mode": "replica",
                    "ref_slots": ["P1", "V1"], "prompt": "Transfer motion from Video 1 onto subject in Picture 1."}
        self.assertFalse(pb.preflight([rep_item], "video", {}, [({"images": ["/p1.png"]}, [])])["ok"])
        self.assertTrue(pb.preflight([rep_item], "video", {}, [({"images": ["/p1.png"], "videos": ["/v1.mp4"]}, [])])["ok"])

    def test_openai_http_thinking_off_and_self_recovery(self):
        import asyncio
        from app.agent_providers import openai_http as oh

        calls: list[dict] = []

        class FakeResp:
            def __init__(self, status_code: int, lines: list[str]):
                self.status_code = status_code
                self._lines = lines

            async def __aenter__(self):
                return self

            async def __aexit__(self, *a):
                return False

            async def aread(self):
                return b"unsupported thinking"

            async def aiter_lines(self):
                for ln in self._lines:
                    yield ln

        class FakeClient:
            def __init__(self, *a, **kw):
                pass

            async def __aenter__(self):
                return self

            async def __aexit__(self, *a):
                return False

            def stream(self, method, url, headers=None, json=None):
                calls.append(dict(json or {}))
                if len(calls) == 1:
                    # 第一次模拟推理模型耗尽在 reasoning_content、正文 0 字
                    return FakeResp(200, [
                        'data: {"choices":[{"delta":{"reasoning_content":"很多思考..."}}]}',
                        'data: [DONE]',
                    ])
                # 第二次应自动附带 thinking={"type":"disabled"} 并吐出正文
                return FakeResp(200, [
                    'data: {"choices":[{"delta":{"content":"最终节拍表"}}]}',
                    'data: [DONE]',
                ])

        async def run():
            out = []
            agent = {"id": "a1", "base_url": "http://127.0.0.1:9999/v1",
                     "model_ref": "deepseek-flash", "native_tools": False}
            with mock.patch.object(oh, "_async_client", lambda *a, **kw: FakeClient()), \
                    mock.patch.object(oh, "_key", return_value="test-key"):
                async for ev in oh.chat_stream(agent, "拆分剧本", model="deepseek-flash"):
                    out.append(ev)
            return out

        events = asyncio.run(run())
        self.assertEqual(len(calls), 2, "思考耗尽应自动触发一次无思考重试")
        self.assertEqual(calls[1].get("thinking"), {"type": "disabled"})
        self.assertTrue(any(isinstance(x, str) and "最终节拍表" in x for x in events))


if __name__ == "__main__":
    unittest.main(verbosity=2)
