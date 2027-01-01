# -*- coding: utf-8 -*-
"""AI 创作台：阶段状态机 / 立项锁硬门 / skills 注册表 / 提示词适配 / 画布同步。

存储层 patch 到临时目录，不碰真实 data/（AGENTS §6 血的教训）。
"""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app import config, studio_run, studio_skills, studio_store
from app.studio_store import StudioError


class StudioBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = patch.object(config, "DATA_DIR", Path(self.tmp.name))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.project = studio_store.create_project(
            "测试剧", "idea", "一个外卖员发现订单来自未来")

    def confirm_locks(self):
        return studio_store.set_locks(self.project["id"], {
            "genre": "都市奇幻", "aspect": "9:16", "style": "韩系电影感",
            "model": "h3", "seam": "tail-frame", "duration_s": 60}, confirm=True)


class LockGateTests(StudioBase):
    def test_run_before_confirm_rejected(self):
        project = studio_store.get_project(self.project["id"])
        with self.assertRaises(StudioError) as ctx:
            studio_store.require_runnable(project, "script")
        self.assertIn("立项锁", str(ctx.exception))

    def test_confirm_missing_locks_rejected(self):
        with self.assertRaises(StudioError) as ctx:
            studio_store.set_locks(self.project["id"], {}, confirm=True)
        self.assertIn("题材", str(ctx.exception))

    def test_confirm_then_edit_lock_revokes_and_stales(self):
        project = self.confirm_locks()
        self.assertTrue(project["locks"]["confirmed"])
        studio_store.set_stage(self.project["id"], "script",
                               {"content": "## 场1 街头", "status": "done"})
        project = studio_store.set_locks(self.project["id"], {"style": "国漫"})
        self.assertFalse(project["locks"]["confirmed"])
        self.assertEqual(project["stages"]["script"]["status"], "stale")

    def test_upstream_edit_marks_downstream_stale_not_cleared(self):
        self.confirm_locks()
        studio_store.set_stage(self.project["id"], "board",
                               {"content": "镜1", "status": "done"})
        project = studio_store.set_stage(self.project["id"], "script",
                                         {"content": "新剧本", "status": "done"})
        self.assertEqual(project["stages"]["board"]["status"], "stale")
        self.assertEqual(project["stages"]["board"]["content"], "镜1")


class SkillRegistryTests(StudioBase):
    def test_builtin_skills_cover_stages(self):
        stages = {s["stage"] for s in studio_skills.list_skills()}
        self.assertTrue({"lock", "script", "asset", "board", "generate", "qc"} <= stages)

    def test_disable_and_edit_and_reset(self):
        studio_skills.update_skill("novel-to-script",
                                   {"enabled": False, "template": "自定义 {source} {nope}"})
        self.assertIsNone(studio_skills.skill_for_stage("script"))
        self.assertEqual(studio_skills.unknown_variables("自定义 {source} {nope}"),
                         ["nope"])
        row = studio_skills.reset_skill("novel-to-script")
        self.assertTrue(row["enabled"])
        self.assertFalse(row["customized"])

    def test_render_keeps_unknown_variables(self):
        out = studio_skills.render("A {source} B {nope}", {"source": "素材"})
        self.assertEqual(out, "A 素材 B {nope}")


class AdaptTests(unittest.TestCase):
    SHOT = {"shot": "特写", "camera": "缓慢推镜", "action": "她抬头看向镜头",
            "dialogue": "你来了"}

    def test_h3_six_part_shape(self):
        out = studio_skills.adapt_prompt("h3", self.SHOT, "韩系电影感", ["红围巾"])
        for part in ("subject_definitions", "summary", "retention_analysis",
                     "detailed_description", "overall_soundscape",
                     "non_diegetic_music"):
            self.assertIn(part, out)
        self.assertNotIn("不要", out.split("detailed_description", 1)[-1])

    def test_seedance_and_others(self):
        seed = studio_skills.adapt_prompt("seedance", self.SHOT)
        for part in ("【主体】", "【动作】", "【场景】", "【光影】", "【运镜】",
                     "【台词】", "【一致性】"):
            self.assertIn(part, seed)
        self.assertIn("不变脸", seed)
        self.assertTrue(studio_skills.adapt_prompt("krea2", self.SHOT, "电影感")
                        .startswith("电影感"))
        self.assertIn("保持不变", studio_skills.adapt_prompt(
            "qwen2.1", self.SHOT, "", ["红围巾"]))
        self.assertIn("照片感", studio_skills.adapt_prompt("moss", self.SHOT))


class ParseTests(unittest.TestCase):
    def test_parse_assets_and_board(self):
        assets = studio_run.parse_assets(
            "- [角色] 林晚 | 红围巾，黑长发 | 全身定妆，韩系电影感\n"
            "- [场景] 便利店 | 暖黄灯光 | 全景空镜")
        self.assertEqual([a["name"] for a in assets], ["林晚", "便利店"])
        board = studio_run.parse_board(
            "镜1 | 特写 | 缓慢推镜 | 林晚抬头 | 你来了 | 6 | 资产:林晚,便利店\n"
            "镜2 | 全景 | 固定 | 雨夜街道 |  | 4 | 资产:便利店")
        self.assertEqual(len(board), 2)
        self.assertEqual(board[0]["asset_names"], ["林晚", "便利店"])
        self.assertEqual(board[0]["duration_s"], 6.0)


class CanvasSyncTests(StudioBase):
    def test_sync_creates_nodes_links_and_is_idempotent(self):
        self.confirm_locks()
        studio_store.set_stage(self.project["id"], "asset", {
            "content": "x", "status": "done", "items": [
                {"id": "a1", "kind": "角色", "name": "林晚", "anchor": "红围巾",
                 "prompt": "定妆图", "image_url": "", "node_id": ""}]})
        studio_store.set_stage(self.project["id"], "board", {
            "content": "x", "status": "done", "items": [
                {"id": "b1", "no": 1, "shot": "特写", "camera": "推镜",
                 "action": "抬头", "dialogue": "", "duration_s": 5,
                 "asset_names": ["林晚"], "prompt": "p", "node_id": ""}]})
        canvas = {"id": "c1", "nodes": [], "connections": []}
        with patch.object(studio_run.canvas_store, "new_canvas",
                          lambda title="": canvas), \
             patch.object(studio_run.canvas_store, "load_canvas",
                          lambda cid: canvas), \
             patch.object(studio_run.canvas_store, "save_canvas",
                          lambda c: c):
            out = studio_run.sync_to_canvas(self.project["id"])
            again = studio_run.sync_to_canvas(self.project["id"])
        self.assertEqual(out["canvas_id"], "c1")
        self.assertEqual(len(canvas["nodes"]), 2)
        self.assertEqual(len(canvas["connections"]), 1)
        self.assertEqual(again["asset_nodes"], 1)

    def test_no_agent_config_errors_honestly(self):
        self.confirm_locks()
        with patch.object(studio_run.agent_store, "list_agents", lambda: []):
            with self.assertRaises(StudioError) as ctx:
                studio_run.run_text_stage(self.project["id"], "script")
        self.assertIn("还没有配置", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
