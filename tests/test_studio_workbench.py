# -*- coding: utf-8 -*-
"""AI 创作台与 AI 助手打通：选助手（含本机 CLI）、引导数据、流式出稿、铺画布与前端契约。"""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app import (agent_providers, agent_store, canvas_store, config, film_lab,
                 gen_api, h3_lint, routes_skill_packs, routes_studio_projects,
                 studio_agent, studio_store, tasks)
from app.studio_store import StudioError


def _parse_sse(raw: str) -> list[dict]:
    events = []
    for line in raw.splitlines():
        if line.startswith("data: "):
            events.append(json.loads(line[6:]))
    return events


class StudioWorkbenchTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        for mod, key, val in [
            (config, "DATA_DIR", root / "data"),
            (config, "HOME_ROOT", root),
            (config, "CANVAS_DIR", root / "data" / "canvases"),
            (config, "ASSET_DIR", root / "assets"),
            (agent_store, "FILE", root / "data" / "agents.json"),
        ]:
            p = patch.object(mod, key, val)
            p.start()
            self.addCleanup(p.stop)
        (root / "data" / "canvases").mkdir(parents=True, exist_ok=True)
        app = FastAPI()
        app.include_router(routes_studio_projects.router)
        app.include_router(routes_skill_packs.router)
        self.client = TestClient(app)
        self.addCleanup(self.client.close)

    def _add_cli_agent(self, name="本机 WorkBuddy", cli_id="workbuddy", models=None):
        row = agent_store.upsert({
            "name": name,
            "type": "cli-agent",
            "cli_id": cli_id,
            "models": list(models or []),
            "enabled": True,
        })
        agent_store.mark_tested(row["id"], True)
        return row

    def _add_api_agent(self, name="外部 API", models=None):
        return agent_store.upsert({
            "name": name,
            "type": "openai-http",
            "base_url": "https://example.invalid/v1",
            "api_key": "test-placeholder",
            "models": list(models or []),
            "enabled": True,
        })

    def test_pick_agent_supports_cli_empty_models(self):
        with self.assertRaises(StudioError):
            studio_agent.pick_agent()
        cli = self._add_cli_agent(models=[])
        agent, model = studio_agent.pick_agent()
        self.assertEqual(agent["id"], cli["id"])
        self.assertEqual(model, "")
        # 显式指定模型时覆盖默认空值
        agent2, model2 = studio_agent.pick_agent(cli["id"], "hy4flash")
        self.assertEqual(agent2["id"], cli["id"])
        self.assertEqual(model2, "hy4flash")
        # 外部 API 未填模型时仍明确报错
        api_row = self._add_api_agent(models=[])
        with self.assertRaises(StudioError):
            studio_agent.pick_agent(api_row["id"])

    def test_bootstrap_payload_and_pack_status(self):
        self._add_cli_agent()
        res = self.client.get("/api/studio/bootstrap")
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertEqual(len(data["agents"]), 1)
        self.assertEqual(data["agents"][0]["kind_label"], "CLI")
        self.assertTrue(data["agents"][0]["default_label"])
        self.assertEqual(data["pack"]["id"], film_lab.PACK)
        self.assertFalse(data["pack"]["installed"])
        self.assertEqual(len(data["film_categories"]), 14)
        self.assertIn("《门铃》", data["example"]["title"])
        # 安装技能包后 bootstrap 反映 installed=True
        ins = self.client.post("/api/prompt-skills/packs", json={"source_dir": film_lab.SOURCE})
        self.assertEqual(ins.status_code, 200)
        res2 = self.client.get("/api/studio/bootstrap")
        self.assertTrue(res2.json()["pack"]["installed"])

    def test_film_draft_stream_sse_and_error_path(self):
        cli = self._add_cli_agent()
        captured = {}

        async def fake_stream(agent, prompt, history, model, system):
            captured["native_tools"] = agent.get("native_tools")
            captured["model"] = model
            captured["prompt"] = prompt
            yield "第一段 "
            yield "第二段"

        with patch.object(agent_providers, "stream", side_effect=fake_stream):
            res = self.client.post("/api/studio/film-draft/stream", json={
                "skill": "tyf-05-board",
                "text": "修表师按响门铃",
                "agent_id": cli["id"],
                "meta": {"aspect": "16:9", "duration": "12"},
            })
        self.assertEqual(res.status_code, 200)
        events = _parse_sse(res.text)
        types = [e["type"] for e in events]
        self.assertEqual(types, ["start", "delta", "delta", "done"])
        self.assertEqual(events[-1]["text"], "第一段 第二段")
        self.assertFalse(captured["native_tools"])
        self.assertEqual(captured["model"], "")
        self.assertIn("画幅=16:9", captured["prompt"])
        self.assertIn("时长=12秒", captured["prompt"])
        # 空文本返回 SSE error，不调 provider
        res_err = self.client.post("/api/studio/film-draft/stream", json={
            "skill": "tyf-05-board", "text": "   ",
        })
        self.assertEqual(res_err.status_code, 200)
        err_events = _parse_sse(res_err.text)
        self.assertEqual(err_events[0]["type"], "error")

    def test_draft_to_canvas_splits_doorbell_h3_cleanly(self):
        res = self.client.post("/api/studio/film-draft/to-canvas", json={
            "draft": film_lab._EXAMPLE,
            "title": "门铃范例",
            "skill": "tyf-00-director",
        })
        self.assertEqual(res.status_code, 200)
        body = res.json()
        self.assertEqual(body["node_count"], 2)
        self.assertTrue(body["url"].startswith("/h3?id="))
        canvas = canvas_store.load_canvas(body["canvas_id"])
        self.assertEqual(len(canvas["nodes"]), 2)
        for node in canvas["nodes"]:
            self.assertEqual(node["type"], "minimax")
            prompt = node["segments"][0]["prompt"]
            self.assertNotIn("## G02", prompt)
            self.assertTrue(h3_lint.lint_text(prompt, 6, "16:9")["ok"])

        # 追加 @ 分隔资产生图草稿到同一张画布
        res2 = self.client.post("/api/studio/film-draft/to-canvas", json={
            "draft": "A01 修表师定妆图\n@\nL01 修表铺空景",
            "skill": "tyf-04-design",
            "canvas_id": body["canvas_id"],
        })
        self.assertEqual(res2.status_code, 200)
        self.assertEqual(res2.json()["node_count"], 2)
        canvas2 = canvas_store.load_canvas(body["canvas_id"])
        self.assertEqual(len(canvas2["nodes"]), 4)
        self.assertEqual(canvas2["nodes"][2]["type"], "image")
        self.assertEqual(canvas2["nodes"][3]["type"], "image")

    def test_frontend_workbench_contracts(self):
        html = (ROOT / "static" / "studio.html").read_text(encoding="utf-8")
        js = (ROOT / "static" / "js" / "studio.js").read_text(encoding="utf-8")
        css = (ROOT / "static" / "css" / "studio.css").read_text(encoding="utf-8")
        ga = (ROOT / "static" / "js" / "global-agent.js").read_text(encoding="utf-8")
        for token in ("id=\"stAgentSel\"", "id=\"stModelSel\"", "id=\"btnOpenChat\"",
                      "id=\"newProjMask\"", "id=\"viewFilm\"", "id=\"viewProjects\"",
                      "id=\"skillsPanel\""):
            self.assertIn(token, html)
        for token in ("/api/studio/bootstrap", "/api/studio/film-draft/stream",
                      "/api/studio/film-draft/to-canvas", "openWithDraft"):
            self.assertIn(token, js)
        self.assertNotIn("window.prompt(", js)
        self.assertIn("openWithDraft", ga)
        self.assertIn("body.st-embed", css)
        self.assertIn("preview-grid", js)
        self.assertIn("st-canvas-frame", js)

    def test_step1_script_draft_and_step2_specs_and_step3_preview_grid(self):
        self._add_cli_agent()
        p = studio_store.create_project("门铃短片", "idea", "修表师按响柜台铜铃，绿木门缓缓打开")["id"]

        async def fake_stream(agent, prompt, history, model, system):
            yield "## 场1 钟表铺 · 雨夜\n人物：修表师\n动作：指尖按下柜台铜铃，绿木门缓缓向内推开\n台词：修表师「来了。」"

        # Step 1: 无需先锁画风模型，直接起稿分场剧本
        with patch.object(agent_providers, "stream", side_effect=fake_stream):
            res = self.client.post(f"/api/studio/projects/{p}/script/draft", json={})
        self.assertEqual(res.status_code, 200)
        self.assertIn("场1", res.json()["project"]["stages"]["script"]["content"])

        # Step 2: 锁定单镜时长 + 画质 + 画幅 + 画风
        res2 = self.client.put(f"/api/studio/projects/{p}/locks", json={
            "genre": "文艺短片", "aspect": "16:9", "shot_duration_s": 8,
            "quality": "2k", "style": "胶片文艺", "style_prompt": "16mm 胶片暖光",
            "duration_s": 24, "model": "h3", "seam": "tail-frame", "confirm": True,
        })
        self.assertEqual(res2.status_code, 200)
        locks = res2.json()["project"]["locks"]
        self.assertTrue(locks["confirmed"])
        self.assertEqual(locks["shot_duration_s"], 8)
        self.assertEqual(locks["quality"], "2k")

        # Step 3: 关键镜头九宫格试拍 + 轮询回填 + 标记确认
        captured = {}
        def fake_submit(payload):
            captured.update(payload)
            return {"id": "grid_task_1"}

        with patch.object(gen_api, "submit", side_effect=fake_submit):
            res3 = self.client.post(f"/api/studio/projects/{p}/preview-grid", json={"mode": "grid9"})
        self.assertEqual(res3.status_code, 200)
        entry = res3.json()["entry"]
        self.assertEqual(entry["mode"], "grid9")
        self.assertEqual(captured["params"]["aspect_ratio"], "16:9")
        self.assertEqual(captured["params"]["megapixels"], 1.5)
        self.assertIn("3x3", captured["prompt"])

        fake_task = {"status": "succeeded", "result": {"images": ["/assets/output/grid9.png"]}}
        with patch.object(tasks, "get", return_value=fake_task):
            polled = self.client.get(f"/api/studio/projects/{p}/preview-grid").json()["preview_grid"]
        self.assertEqual(polled[0]["status"], "done")
        self.assertEqual(polled[0]["url"], "/assets/output/grid9.png")

        approved = self.client.post(
            f"/api/studio/projects/{p}/preview-grid/{entry['id']}/approve",
            json={"approved": True},
        ).json()["preview_grid"]
        self.assertTrue(approved[0]["approved"])

    def test_prompt_box_normalizes_aspect_param(self):
        captured = {}
        def fake_submit(payload):
            captured.update(payload)
            return {"id": "pb_1"}
        with patch.object(gen_api, "submit", side_effect=fake_submit):
            res = self.client.post("/api/studio/prompt-box/submit", json={
                "mode": "image", "prompt": "一只黑猫",
                "params": {"aspect": "16:9", "duration": 6},
            })
        self.assertEqual(res.status_code, 200)
        self.assertEqual(captured["params"]["aspect_ratio"], "16:9")
        self.assertNotIn("aspect", captured["params"])
        self.assertNotIn("duration", captured["params"])

    def test_asset_sheet_modes_and_grounded_preview_refs(self):
        p = studio_store.create_project("钟表铺", "idea", "女修表师按响铜铃")["id"]
        studio_store.set_locks(p, {
            "genre": "文艺短片", "aspect": "16:9", "style": "胶片文艺",
            "style_prompt": "16mm胶片暖光", "duration_s": 12,
            "model": "h3", "seam": "tail-frame", "confirm": True,
        }, confirm=True)
        items = [
            {"id": "c1", "kind": "角色", "name": "修表师", "sheet_mode": "sheet3",
             "seed": 184372, "anchor": "30岁女，短黑发，眉尾浅疤，藏蓝围裙",
             "prompt": "女修表师定妆", "image_url": "",
             "views": {"sheet": {"url": "", "status": ""}}},
            {"id": "s1", "kind": "场景", "name": "钟表铺", "sheet_mode": "grid5",
             "seed": 223344, "anchor": "正中蓝毡柜台，右后绿木门，右侧木格窗",
             "prompt": "旧钟表铺室内", "image_url": "",
             "views": {"sheet": {"url": "", "status": ""}}},
        ]
        studio_store.set_stage(p, "asset", {"content": "ok", "items": items, "status": "done"})

        # 3View 角色提示词预览：4:3、2.0MP、固定 seed、恰好三格、不含「左侧面」
        prev_c = self.client.post(f"/api/studio/projects/{p}/assets/c1/prompt-preview", json={}).json()
        self.assertEqual(prev_c["params"]["aspect_ratio"], "4:3")
        self.assertEqual(prev_c["params"]["megapixels"], 2.0)
        self.assertEqual(prev_c["params"]["seed"], 184372)
        self.assertIn("恰好三格", prev_c["prompt"])
        self.assertNotIn("左侧面", prev_c["prompt"])

        # 切到四格纯图板：16:9、全图共4格、无脸全身立绘、画面零文字
        prev_c4 = self.client.post(f"/api/studio/projects/{p}/assets/c1/prompt-preview",
                                   json={"sheet_mode": "sheet4"}).json()
        self.assertEqual(prev_c4["params"]["aspect_ratio"], "16:9")
        self.assertIn("全图共4格", prev_c4["prompt"])
        self.assertIn("无脸全身立绘", prev_c4["prompt"])
        self.assertIn("画面零文字", prev_c4["prompt"])

        # 五宫格场景：16:9、共5格、严禁切开近端墙体
        prev_s = self.client.post(f"/api/studio/projects/{p}/assets/s1/prompt-preview", json={}).json()
        self.assertEqual(prev_s["params"]["aspect_ratio"], "16:9")
        self.assertIn("五宫格", prev_s["prompt"])
        self.assertIn("严禁切开近端墙体", prev_s["prompt"])

        # 主角与场景图完成后，垫图试拍自动走 qwen21-turbo-edit 并挂入两张参考图
        items[0]["views"]["sheet"]["url"] = "/assets/output/hero.png"
        items[0]["image_url"] = "/assets/output/hero.png"
        items[1]["views"]["sheet"]["url"] = "/assets/output/shop.png"
        items[1]["image_url"] = "/assets/output/shop.png"
        studio_store.set_stage(p, "asset", {"content": "ok", "items": items, "status": "done"})

        captured = {}
        def fake_submit(payload):
            captured.update(payload)
            return {"id": "grounded_1"}

        with patch.object(gen_api, "submit", side_effect=fake_submit):
            res = self.client.post(f"/api/studio/projects/{p}/preview-grid", json={"mode": "single"})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(captured["model_id"], "builtin/qwen21-turbo-edit")
        self.assertEqual(captured["refs"]["images"], ["/assets/output/hero.png", "/assets/output/shop.png"])
        self.assertEqual(res.json()["entry"]["used_refs"], ["角色·修表师", "场景·钟表铺"])


if __name__ == "__main__":
    unittest.main()
