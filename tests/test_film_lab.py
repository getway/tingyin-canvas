"""视频工坊的公开模板、助手安装、文本出稿和隔离契约。"""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app import (agent_pipelines, config, film_lab, h3_lint, prompt_skills, routes_prompt_ai,
                 routes_skill_packs, routes_studio_projects, skill_packs,
                 studio_run, studio_skills)


class FilmLabTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        for mod, key, value in [(config, "DATA_DIR", Path(tmp.name)),
                                (config, "HOME_ROOT", Path(tmp.name)),
                                (prompt_skills, "BUILTIN_DIR", Path(tmp.name) / "recipes")]:
            change = patch.object(mod, key, value)
            change.start()
            self.addCleanup(change.stop)
        app = FastAPI()
        app.include_router(routes_studio_projects.router)
        app.include_router(routes_skill_packs.router)
        app.include_router(routes_prompt_ai.router)
        self.client = TestClient(app)
        self.addCleanup(self.client.close)

    def test_pack_roundtrip(self):
        url = "/api/prompt-skills/packs"
        sources = self.client.get(url).json()["sources"]
        opts = {"source_dir": next(s["path"] for s in sources if s["path"] == film_lab.SOURCE)}
        result = self.client.post(url, json=opts).json()["pack"]
        self.assertEqual(len(result["skills"]), 14)
        self.assertEqual(result["entry"], "tyf-00-director/SKILL.md")
        self.assertIn(film_lab.PACK, skill_packs.index_doc())
        for rel, content in film_lab.pack_files():
            self.assertEqual(skill_packs.read_page(film_lab.PACK, rel)["content"], content.decode())
        self.assertEqual(self.client.post(url, json=opts).status_code, 409)
        self.assertEqual(self.client.delete(url + "/" + film_lab.PACK).status_code, 200)
        self.assertFalse(skill_packs.list_packs())

    def test_shot_bridge_is_an_independent_pack(self):
        url = "/api/prompt-skills/packs"
        pid = "ty-shot-bridge"
        opts = {"source_dir": "builtin:" + pid}
        self.assertIn(opts["source_dir"], [s["path"] for s in self.client.get(url).json()["sources"]])
        self.client.post(url, json={"source_dir": film_lab.SOURCE})
        before = skill_packs.files(film_lab.PACK)
        result = self.client.post(url, json=opts).json()["pack"]
        self.assertEqual(result["id"], pid)
        self.assertEqual([s["name"] for s in result["skills"]], [pid])
        text = (config.STATIC_DIR / "skills" / pid / "SKILL.md").read_text(encoding="utf-8")
        self.assertEqual(skill_packs.read_page(pid, "SKILL.md")["content"], text)
        self.assertEqual(self.client.post(url, json=opts).status_code, 409)
        self.assertEqual(self.client.delete(url + "/" + pid).status_code, 200)
        self.assertEqual(before, skill_packs.files(film_lab.PACK))

    def test_recipes_preserve_user_data(self):
        recipes = film_lab.recipes()
        self.assertEqual(len(recipes), 6)
        self.assertEqual(sorted(r["targets"][0] for r in recipes), ["h3"] * 3 + ["image"] * 3)
        first = recipes[0]["id"]
        agent_pipelines.upsert_skill(dict(id=first, prompt="自定义"))
        self.assertEqual(prompt_skills.install_builtins()["added"], [])
        self.assertEqual(sum(bool(r.get("on_demand")) for r in prompt_skills.all_skills()), 5)
        self.assertEqual(prompt_skills.select(first)["prompt"], "自定义")
        self.assertIsNone(prompt_skills.select(""))
        for r in recipes[1:]:
            row = prompt_skills.select(r["id"], r["targets"][0], r["tasks"][0])
            self.assertEqual(row["prompt"], r["prompt"])
            self.assertNotIn(r["id"], [s["id"] for s in agent_pipelines.load()["skills"]])
        self.assertIsNone(prompt_skills.select("tyf-08-h3", "image"))

    def test_draft_text_only(self):
        url = "/api/studio/film-draft"
        agent = {"native_tools": True}
        with patch.object(studio_run, "_pick_agent", return_value=(agent, "test")), \
             patch.object(studio_run, "_collect", new=AsyncMock(return_value="已完成")) as call:
            req = dict(skill="tyf-05-board", text="一声钟响", refs=["private-ref"])
            self.assertEqual(self.client.post(url, json=req).json()["draft"], "已完成")
            safe, prompt, model = call.await_args.args
            self.assertFalse(safe["native_tools"])
            self.assertTrue(agent["native_tools"])
            self.assertNotIn("private-ref", prompt)
            self.assertIn("一声钟响", prompt)
            self.assertIn(studio_skills.get_skill(req["skill"])["template"], prompt)
            call.return_value = ""
            self.assertEqual(self.client.post(url, json=req).status_code, 502)

    def test_no_fallback_or_sensitive_request(self):
        with patch.object(studio_run, "_pick_agent") as pick:
            for text in ["", "password=placeholder", "/" + "home" + "/example/story"]:
                with self.assertRaises(studio_run.StudioError):
                    studio_run.film_draft("tyf-01-script", text)
            studio_skills.update_skill("tyf-01-script", {"enabled": False})
            for name in ["tyf-01-script", "novel-to-script", "missing"]:
                with self.assertRaises(studio_run.StudioError):
                    studio_run.film_draft(name, "钟响")
            pick.assert_not_called()
        studio_skills.update_skill("novel-to-script", {"enabled": False})
        self.assertIsNone(studio_skills.skill_for_stage("script"))

    def test_custom_rules_local_only(self):
        before = film_lab.pack_files()
        studio_skills.update_skill("tyf-02-continuity", {"template": "local-only"})
        def ask():
            return film_lab.draft_prompt(studio_skills.get_skill("tyf-00-director"),
                                         "钟声", studio_skills.list_skills())
        self.assertIn("local-only", ask())
        studio_skills.update_skill("tyf-02-continuity", {"enabled": False})
        self.assertNotIn("local-only", ask())
        self.assertEqual(before, film_lab.pack_files())

    def rewrite(self, key, source, result, **options):
        with patch.object(routes_prompt_ai, "_pick", return_value=({}, "test")), \
             patch.object(routes_prompt_ai, "_stream_text", new=AsyncMock(return_value=result)) as call:
            response = self.client.post("/api/prompt-tasks", json=dict(
                skill_id=key, prompt=source, task="expand", target="h3", **options))
            return response, call.await_args.args[3]

    def test_natural_language_only_on_explicit_selection(self):
        result = "门缓缓打开，指尖停在门铃上。"
        response, rules = self.rewrite("tyf-07-motion", "开门", result)
        self.assertEqual(response.json()["text"], result)
        self.assertNotIn("严格按下面六行", rules)
        self.assertEqual(self.rewrite("", "开门", result)[0].status_code, 502)

    def test_h3_modes_and_filtering(self):
        base = "\n".join(k + ": example" for k in film_lab.BASE_FIELDS)
        full = "\n".join(k + ": example" for k in routes_prompt_ai.SECTIONS)
        key = "tyf-08-h3"
        for mode in ("T2VA", "I2VA", "FL2VA", "L2VA"):
            response, rules = self.rewrite(key, mode + " 按铃", base)
            self.assertEqual(response.json()["text"], base)
            self.assertNotIn("严格按下面六行", rules)
        for bad in (base.rsplit("\n", 1)[0], base + "\n" + base, base.replace(": example", ":")):
            self.assertEqual(self.rewrite(key, "按铃", bad)[0].status_code, 502)
        self.assertEqual(self.rewrite(key, "Ref2VA 按铃", full)[0].status_code, 200)
        self.assertEqual(self.rewrite(key, "按铃", base, extra="全参考")[0].status_code, 502)
        self.assertEqual(self.rewrite("tyf-10-rewrite", base, "缺段")[0].status_code, 502)
        self.assertIsNone(prompt_skills.select(key, "h3", "translate"))

    def test_frame_vs_full_reference(self):
        facts = routes_prompt_ai.prompt_materials.Facts()
        facts.materials.append(routes_prompt_ai.prompt_materials.Material(
            kind="picture", index=1, name="frame", url=""))
        skill = prompt_skills.select("tyf-08-h3")
        def fields(extra):
            return film_lab.video_fields(skill, "expand", "h3", {"extra": extra},
                                         facts, routes_prompt_ai.SECTIONS, routes_prompt_ai.EXTRA_MAX)
        self.assertEqual(fields(""), tuple(routes_prompt_ai.SECTIONS))
        self.assertEqual(fields("用作视频首帧"), film_lab.BASE_FIELDS)
        self.assertEqual(fields("以尾帧结束"), film_lab.BASE_FIELDS)

    def test_example_segments(self):
        import re
        example = dict(film_lab.pack_files())["tyf-00-director/references/doorbell.md"].decode()
        segments = re.findall(r"integrated_multimodal_description:.*?non_diegetic_music:\s*None\.",
                              example, re.S)
        self.assertEqual(len(segments), 2)
        nodes = json.loads(dict(film_lab.pack_files())["tyf-00-director/references/nodes.json"])
        self.assertEqual([r["text"] for r in nodes["items"]], segments)
        for seg in segments:
            self.assertTrue(h3_lint.lint_text(seg, 6, "16:9")["ok"])


if __name__ == "__main__":
    unittest.main()
