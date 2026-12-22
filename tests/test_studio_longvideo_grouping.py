# -*- coding: utf-8 -*-
"""导演台长视频节点默认分组 + 创建时 AI 辅助（2026-12-22 用户口径）。

分组：两个长视频同步到同一画布，各自成组、分块落位不交替；增量同步
新段只进自己组；手动拖过的节点不挪；手动解组后不自动重建。
AI 辅助：未配置明确报错且状态可查；已配置扩写+拆段；关开关原样。
"""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app import config, longform_prompt, studio_canvas_layout, studio_run, studio_store


def make_project(title, hero, nseg):
    p = studio_store.create_project(title, "idea", title)
    studio_store.set_locks(p["id"], {
        "genre": "都市", "aspect": "9:16", "style": "电影感",
        "model": "h3", "seam": "tail-frame", "duration_s": 60}, confirm=True)
    studio_store.set_stage(p["id"], "asset", {
        "content": "x", "status": "done", "items": [
            {"id": "a1", "kind": "角色", "name": hero, "prompt": "定妆",
             "image_url": "", "node_id": ""},
            {"id": "a2", "kind": "场景", "name": hero + "的街", "prompt": "全景",
             "image_url": "", "node_id": ""}]})
    studio_store.set_stage(p["id"], "board", {
        "content": "x", "status": "done", "items": [
            {"id": f"b{i + 1}", "no": i + 1, "shot": "中景", "camera": "固定",
             "action": "走", "dialogue": "", "duration_s": 8,
             "asset_names": [hero], "prompt": f"第{i + 1}段", "node_id": ""}
            for i in range(nseg)]})
    return p["id"]


class GroupingBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = patch.object(config, "DATA_DIR", Path(self.tmp.name))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.canvas = {"id": "c1", "nodes": [], "connections": [],
                       "settings": {"h3Tidy": True}}
        for name, fn in (("new_canvas", lambda title="": self.canvas),
                         ("load_canvas", lambda cid: self.canvas),
                         ("save_canvas", lambda c: c)):
            p = patch.object(studio_run.canvas_store, name, fn)
            p.start()
            self.addCleanup(p.stop)
        self.a = make_project("长视频甲", "林晚", 6)
        self.b = make_project("长视频乙", "沈舟", 5)
        studio_run.sync_to_canvas(self.a)
        studio_store.update_project(self.b, {"canvas_id": "c1"})
        studio_run.sync_to_canvas(self.b)

    def nodes_of(self, pid):
        return [n for n in self.canvas["nodes"]
                if (n.get("studioRef") or {}).get("project_id") == pid]

    def groups(self):
        return self.canvas["settings"].get("canvasGroups") or []


class GroupingTests(GroupingBase):
    def test_two_projects_each_own_group_and_block(self):
        groups = {g["studioProjectId"]: g for g in self.groups()}
        self.assertEqual(set(groups), {self.a, self.b})
        self.assertIn("长视频甲", groups[self.a]["name"])
        for pid in (self.a, self.b):
            ids = {n["id"] for n in self.nodes_of(pid)}
            self.assertEqual(set(groups[pid]["nodeIds"]), ids)
        # 分块不交替：乙整块在甲整块下方，段序在块内左→右上→下
        a_bottom = max(n["y"] + n["h"] for n in self.nodes_of(self.a))
        b_top = min(n["y"] for n in self.nodes_of(self.b))
        self.assertGreaterEqual(b_top, a_bottom)
        board = sorted((n for n in self.nodes_of(self.a)
                        if n["studioRef"]["stage"] == "board"),
                       key=lambda n: n["studioRef"]["order"])
        self.assertEqual([n["studioRef"]["no"] for n in board],
                         [1, 2, 3, 4, 5, 6])
        self.assertLess(board[0]["x"], board[1]["x"])
        self.assertGreater(board[4]["y"], board[0]["y"])  # 第 5 段换行
        # 无重叠
        nodes = self.canvas["nodes"]
        for i, x in enumerate(nodes):
            for y in nodes[i + 1:]:
                self.assertFalse(
                    x["x"] < y["x"] + y["w"] and y["x"] < x["x"] + x["w"]
                    and x["y"] < y["y"] + y["h"] and y["y"] < x["y"] + x["h"],
                    f"{x['title']} 与 {y['title']} 重叠")

    def test_incremental_segment_only_own_group_manual_untouched(self):
        # 用户把甲镜1拖走，再给甲加第 7 段增量同步
        moved = next(n for n in self.nodes_of(self.a)
                     if n["studioRef"].get("no") == 1)
        moved["x"], moved["y"] = 5000, 5000
        proj = studio_store.get_project(self.a)
        items = proj["stages"]["board"]["items"] + [
            {"id": "b7", "no": 7, "shot": "中景", "camera": "固定",
             "action": "走", "dialogue": "", "duration_s": 8,
             "asset_names": ["林晚"], "prompt": "第7段", "node_id": ""}]
        studio_store.set_stage(self.a, "board",
                               {"content": "x", "status": "done", "items": items})
        studio_run.sync_to_canvas(self.a)
        self.assertEqual((moved["x"], moved["y"]), (5000, 5000))
        seg7 = next(n for n in self.nodes_of(self.a)
                    if n["studioRef"].get("no") == 7)
        groups = {g["studioProjectId"]: g for g in self.groups()}
        self.assertIn(seg7["id"], groups[self.a]["nodeIds"])
        self.assertNotIn(seg7["id"], groups[self.b]["nodeIds"])
        # 新段落在甲块区域（不进乙块）：y 小于乙块顶，或 x 在甲分镜网格列内
        b_top = min(n["y"] for n in self.nodes_of(self.b))
        self.assertLess(seg7["y"], b_top)

    def test_dismissed_group_not_recreated(self):
        self.canvas["settings"]["canvasGroups"] = [
            g for g in self.groups() if g["studioProjectId"] != self.a]
        self.canvas["settings"]["studioGroupDismissed"] = {self.a: True}
        studio_run.sync_to_canvas(self.a)
        pids = {g["studioProjectId"] for g in self.groups()}
        self.assertNotIn(self.a, pids)
        self.assertIn(self.b, pids)

    def test_manual_group_member_not_stolen(self):
        node = self.nodes_of(self.a)[0]
        self.canvas["settings"]["canvasGroups"] = [
            {"id": "grp_manual", "name": "我的组", "color": "#fff",
             "nodeIds": [node["id"]]}]
        studio_run.sync_to_canvas(self.a)
        manual = next(g for g in self.groups() if g["id"] == "grp_manual")
        auto = next(g for g in self.groups()
                    if g.get("studioProjectId") == self.a)
        self.assertIn(node["id"], manual["nodeIds"])
        self.assertNotIn(node["id"], auto["nodeIds"])


class PromptAssistTests(unittest.TestCase):
    def test_unconfigured_status_and_error(self):
        with patch.object(longform_prompt.agent_store, "list_agents",
                          lambda: []):
            st = longform_prompt.ai_status()
            self.assertFalse(st["configured"])
            with self.assertRaises(longform_prompt.PromptAssistError):
                longform_prompt.assist_prompt("少女送信", 6)

    def test_configured_expand_and_split(self):
        agent = {"id": "ag1", "name": "测试助手", "model": "m1"}

        async def fake_collect(a, ask, model):
            return ('{"prompt": "扩写后的整片提示词", '
                    '"segment_prompts": ["段1", "段2", "段3"]}')

        with patch.object(longform_prompt.agent_store, "list_agents",
                          lambda: [agent]), \
             patch.object(longform_prompt.agent_store, "get_agent",
                          lambda aid, raw=False: agent), \
             patch.object(longform_prompt.providers.openai_http, "models_of",
                          lambda a: ["m1"]), \
             patch.object(longform_prompt, "_collect", fake_collect):
            st = longform_prompt.ai_status()
            self.assertTrue(st["configured"])
            self.assertEqual(st["model"], "m1")
            out = longform_prompt.assist_prompt("少女送信", 3)
            self.assertEqual(out["prompt"], "扩写后的整片提示词")
            self.assertEqual(out["segment_prompts"], ["段1", "段2", "段3"])

    def test_empty_prompt_rejected(self):
        with self.assertRaises(longform_prompt.PromptAssistError):
            longform_prompt.assist_prompt("  ", 6)

    def test_group_id_deterministic(self):
        self.assertEqual(studio_canvas_layout.group_id("abc123"),
                         "grp_studio_abc123")


if __name__ == "__main__":
    unittest.main()
