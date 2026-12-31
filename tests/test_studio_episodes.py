# -*- coding: utf-8 -*-
"""AI 创作台集层：默认单集 / 旧项目迁移 / 多集隔离 / 资产共享 / 集 CRUD /
原文切分 / 旧 API 兼容 / episodes HTTP 接口。

契约：project.episodes[] {id,no,title,source_text,duration_target_s,status,
stages:{script,board,generate,qc}}，active_episode_id 指向当前集；
lock/asset 项目级共享；project.stages.script/board 镜像当前集。

存储层 patch 到临时目录，不碰真实 data/（与 test_studio.py 同口径）。
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app import config, studio_store
from app.studio_store import StudioError

EPISODE_STAGES = ("script", "board", "generate", "qc")


def _blank_stage(content="", items=None, status="empty"):
    return {"status": status, "content": content, "items": items or [],
            "error": "", "skill_id": "", "updated_at": 0}


class EpisodeBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = patch.object(config, "DATA_DIR", Path(self.tmp.name))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.project = studio_store.create_project(
            "测试剧", "novel", "一个外卖员发现订单来自未来")
        self.pid = self.project["id"]

    # --- 归一化小工具：集层 mutator 返回 project 或 episode 都能断言 ---
    def fresh(self, result=None):
        """拿到最新 project：result 本身是 project 就用它，否则回读存储。"""
        if isinstance(result, dict):
            if isinstance(result.get("episodes"), list):
                return result
            if isinstance(result.get("project"), dict):
                return result["project"]
        return studio_store.get_project(self.pid)

    def episodes(self, result=None):
        eps = self.fresh(result).get("episodes")
        self.assertIsInstance(eps, list, "project 应带 episodes 列表")
        return eps

    def active(self, result=None):
        project = self.fresh(result)
        eps = self.episodes(project)
        active_id = project.get("active_episode_id")
        self.assertIn(active_id, [e["id"] for e in eps],
                      "active_episode_id 必须指向存在的集")
        return next(e for e in eps if e["id"] == active_id)

    def ep(self, episode_id, result=None):
        for e in self.episodes(result):
            if e["id"] == episode_id:
                return e
        self.fail(f"找不到集 {episode_id}")

    def create_episode(self, title="", source_text="", duration_target_s=60):
        result = studio_store.create_episode(
            self.pid, title, source_text, duration_target_s)
        project = self.fresh(result)
        if isinstance(result, dict) and result.get("id") \
                and "stages" in result and "episodes" not in result:
            return self.ep(result["id"], project), project
        # 返回 project 时，新集是序号最大的一集
        return max(self.episodes(project), key=lambda e: e["no"]), project

    def activate(self, episode_id):
        return self.fresh(studio_store.activate_episode(self.pid, episode_id))

    def write_script(self, episode_id, content):
        return studio_store.set_stage(
            self.pid, "script", {"content": content, "status": "done"},
            episode_id=episode_id)

    def write_board(self, episode_id, item_id, action="抬头"):
        return studio_store.set_stage(
            self.pid, "board",
            {"content": f"镜1 {action}", "status": "done", "items": [
                {"id": item_id, "no": 1, "shot": "特写", "camera": "推镜",
                 "action": action, "dialogue": "", "duration_s": 5,
                 "asset_names": [], "prompt": "p", "node_id": ""}]},
            episode_id=episode_id)


class DefaultEpisodeTests(EpisodeBase):
    def test_new_project_has_one_active_episode(self):
        for project in (self.project, studio_store.get_project(self.pid)):
            eps = self.episodes(project)
            self.assertEqual(len(eps), 1)
            ep = eps[0]
            self.assertEqual(project["active_episode_id"], ep["id"])
            self.assertEqual(ep["no"], 1)
            self.assertTrue(str(ep["title"]).strip())
            # 默认集承接项目原文
            self.assertEqual(ep["source_text"], "一个外卖员发现订单来自未来")
            self.assertGreater(float(ep["duration_target_s"]), 0)
            self.assertTrue(str(ep["status"]).strip())
            for stage in EPISODE_STAGES:
                row = ep["stages"][stage]
                self.assertEqual(row["content"], "")
                self.assertEqual(row["items"], [])
        # create 返回的集与回读的集是同一集
        self.assertEqual(self.episodes(self.project)[0]["id"],
                         self.episodes()[0]["id"])

    def test_get_episode_defaults_to_active(self):
        project = studio_store.get_project(self.pid)
        ep = studio_store.get_episode(project)
        self.assertEqual(ep["id"], project["active_episode_id"])
        ep2, _ = self.create_episode("第二集", "第二集原文")
        project = studio_store.get_project(self.pid)
        self.assertEqual(
            studio_store.get_episode(project, ep2["id"])["title"], "第二集")
        # 未切集时 get_episode() 仍是当前集
        self.assertEqual(studio_store.get_episode(project)["id"],
                         project["active_episode_id"])


class LegacyMigrationTests(EpisodeBase):
    def _write_legacy_project(self):
        """手工构造无 episodes 的旧项目 JSON 写入数据文件。"""
        board_item = {"id": "b1", "no": 1, "shot": "特写", "camera": "推镜",
                      "action": "林晚抬头", "dialogue": "你来了",
                      "duration_s": 5, "asset_names": ["林晚"],
                      "prompt": "p", "node_id": ""}
        asset_item = {"id": "a1", "kind": "角色", "name": "林晚",
                      "anchor": "红围巾", "prompt": "定妆图",
                      "image_url": "", "node_id": ""}
        legacy = {
            "id": "legacyproject01",
            "title": "旧项目",
            "source_kind": "novel",
            "source_text": "旧原文：雨夜便利店",
            "canvas_id": "",
            "locks": dict(studio_store.default_locks(),
                          genre="都市奇幻", style="韩系电影感",
                          confirmed=True),
            "auto_mode": "step",
            "preview_grid": [],
            "queue": {"concurrency": 1, "notified": False, "jobs": [
                {"id": "job1", "kind": "board", "item_id": "b1", "view": "",
                 "status": "done", "task_id": "t1", "error": "",
                 "claim_id": "", "claimed_at": 0,
                 "created_at": 1, "updated_at": 2}]},
            "stages": {
                "lock": _blank_stage(status="confirmed"),
                "script": _blank_stage("## 场1 便利店\n林晚推门进来",
                                       status="done"),
                "asset": _blank_stage("资产清单", [asset_item], "done"),
                "board": _blank_stage("镜1 特写", [board_item], "done"),
                "generate": _blank_stage("", [], "empty"),
                "qc": _blank_stage("", [], "empty"),
            },
            "created_at": 1, "updated_at": 2, "deleted_at": 0,
        }
        path = Path(self.tmp.name) / "studio-projects.json"
        path.write_text(json.dumps({legacy["id"]: legacy},
                                   ensure_ascii=False), encoding="utf-8")
        return legacy

    def test_legacy_project_migrates_to_single_episode(self):
        legacy = self._write_legacy_project()
        project = studio_store.get_project(legacy["id"])
        eps = project.get("episodes")
        self.assertIsInstance(eps, list)
        self.assertEqual(len(eps), 1)
        ep = eps[0]
        self.assertEqual(ep["no"], 1)
        self.assertEqual(project["active_episode_id"], ep["id"])
        # 内容不丢：集内 script/board 承接旧 stages，原文承接项目原文
        self.assertEqual(ep["source_text"], "旧原文：雨夜便利店")
        self.assertEqual(ep["stages"]["script"]["content"],
                         "## 场1 便利店\n林晚推门进来")
        self.assertEqual(ep["stages"]["script"]["status"], "done")
        self.assertEqual([i["id"] for i in ep["stages"]["board"]["items"]],
                         ["b1"])
        # project.stages 镜像当前集，资产仍在项目级
        self.assertEqual(project["stages"]["script"]["content"],
                         ep["stages"]["script"]["content"])
        self.assertEqual([i["id"] for i in project["stages"]["board"]["items"]],
                         ["b1"])
        self.assertEqual([i["id"] for i in project["stages"]["asset"]["items"]],
                         ["a1"])
        # queue job 补 episode_id 指向迁移出的集
        jobs = project["queue"]["jobs"]
        self.assertEqual(len(jobs), 1)
        self.assertEqual(jobs[0].get("episode_id"), ep["id"])

    def test_migration_is_idempotent(self):
        legacy = self._write_legacy_project()
        first = studio_store.get_project(legacy["id"])
        first_id = first["episodes"][0]["id"]
        for _ in range(2):
            again = studio_store.get_project(legacy["id"])
            self.assertEqual(len(again["episodes"]), 1)
            self.assertEqual(again["episodes"][0]["id"], first_id)
            self.assertEqual(again["active_episode_id"], first_id)
        # 写一次（触发落盘）后再读，集 id 仍不变、集数不涨
        studio_store.set_stage(legacy["id"], "script",
                               {"content": "改过的剧本", "status": "done"})
        after = studio_store.get_project(legacy["id"])
        self.assertEqual(len(after["episodes"]), 1)
        self.assertEqual(after["episodes"][0]["id"], first_id)
        self.assertEqual(after["episodes"][0]["stages"]["script"]["content"],
                         "改过的剧本")

    def test_ensure_episodes_idempotent_on_dict(self):
        legacy = self._write_legacy_project()
        project = json.loads(json.dumps(legacy))
        out = studio_store.ensure_episodes(project)
        if isinstance(out, dict) and isinstance(out.get("episodes"), list):
            project = out
        self.assertEqual(len(project["episodes"]), 1)
        ep_id = project["episodes"][0]["id"]
        self.assertEqual(project["active_episode_id"], ep_id)
        out = studio_store.ensure_episodes(project)
        if isinstance(out, dict) and isinstance(out.get("episodes"), list):
            project = out
        self.assertEqual(len(project["episodes"]), 1)
        self.assertEqual(project["episodes"][0]["id"], ep_id)


class EpisodeIsolationTests(EpisodeBase):
    def test_script_and_board_isolated_per_episode(self):
        ep_a = self.active()
        self.write_script(ep_a["id"], "A集剧本")
        self.write_board(ep_a["id"], "bA", "A集动作")
        ep_b, _ = self.create_episode("第二集", "B集原文")
        project = self.activate(ep_b["id"])

        # B 集为空，project.stages 镜像 B（当前集）
        self.assertEqual(self.ep(ep_b["id"], project)["stages"]["script"]["content"], "")
        self.assertEqual(self.ep(ep_b["id"], project)["stages"]["board"]["items"], [])
        self.assertEqual(project["stages"]["script"]["content"], "")
        self.assertEqual(project["stages"]["board"]["items"], [])

        self.write_script(ep_b["id"], "B集剧本")
        # 切回 A：A 内容还在，镜像切回 A，B 内容不串
        project = self.activate(ep_a["id"])
        self.assertEqual(project["stages"]["script"]["content"], "A集剧本")
        self.assertEqual([i["id"] for i in project["stages"]["board"]["items"]],
                         ["bA"])
        self.assertEqual(
            studio_store.get_episode(project, ep_b["id"])["stages"]["script"]["content"],
            "B集剧本")
        # stage_row：带 episode_id 取指定集，不带取当前集
        self.assertEqual(
            studio_store.stage_row(project, "script", episode_id=ep_b["id"])["content"],
            "B集剧本")
        self.assertEqual(
            studio_store.stage_row(project, "script")["content"], "A集剧本")
        self.assertEqual(
            [i["id"] for i in studio_store.stage_row(
                project, "board", episode_id=ep_a["id"])["items"]], ["bA"])

    def test_write_to_inactive_episode_keeps_mirror_on_active(self):
        ep_a = self.active()
        ep_b, _ = self.create_episode("第二集", "")
        self.activate(ep_b["id"])
        self.write_script(ep_b["id"], "B集剧本")
        # 当前集是 B 时按 episode_id 写 A，镜像仍是 B
        project = self.fresh(self.write_script(ep_a["id"], "A集剧本"))
        self.assertEqual(project["active_episode_id"], ep_b["id"])
        self.assertEqual(project["stages"]["script"]["content"], "B集剧本")
        self.assertEqual(self.ep(ep_a["id"], project)["stages"]["script"]["content"],
                         "A集剧本")


class SharedAssetTests(EpisodeBase):
    def test_asset_stage_shared_across_episodes(self):
        ep_a = self.active()
        studio_store.set_stage(self.pid, "asset", {
            "content": "资产清单", "status": "done", "items": [
                {"id": "a1", "kind": "角色", "name": "林晚",
                 "anchor": "红围巾", "prompt": "定妆图",
                 "image_url": "", "node_id": ""}]})
        ep_b, _ = self.create_episode("第二集", "")
        project = self.activate(ep_b["id"])
        # 两集看到同一份 asset
        for eid in (ep_a["id"], ep_b["id"]):
            row = studio_store.stage_row(project, "asset", episode_id=eid)
            self.assertEqual([i["id"] for i in row["items"]], ["a1"])
        self.assertEqual([i["id"] for i in project["stages"]["asset"]["items"]],
                         ["a1"])
        # 在 B 集写 asset（带 episode_id），切回 A 仍是同一份
        studio_store.set_stage(self.pid, "asset", {
            "content": "资产清单v2", "status": "done", "items": [
                {"id": "a1", "kind": "角色", "name": "林晚",
                 "anchor": "红围巾", "prompt": "定妆图",
                 "image_url": "", "node_id": ""},
                {"id": "a2", "kind": "场景", "name": "便利店",
                 "anchor": "暖黄灯光", "prompt": "全景空镜",
                 "image_url": "", "node_id": ""}]},
            episode_id=ep_b["id"])
        project = self.activate(ep_a["id"])
        row = studio_store.stage_row(project, "asset", episode_id=ep_a["id"])
        self.assertEqual([i["id"] for i in row["items"]], ["a1", "a2"])
        self.assertEqual(project["stages"]["asset"]["content"], "资产清单v2")

    def test_locks_shared_across_episodes(self):
        studio_store.set_locks(self.pid, {
            "genre": "都市奇幻", "aspect": "9:16", "style": "韩系电影感",
            "model": "h3", "seam": "tail-frame", "duration_s": 60},
            confirm=True)
        ep_b, _ = self.create_episode("第二集", "")
        project = self.activate(ep_b["id"])
        self.assertTrue(project["locks"]["confirmed"])
        self.assertEqual(project["locks"]["style"], "韩系电影感")


class EpisodeCrudTests(EpisodeBase):
    def test_create_increments_no_and_stores_fields(self):
        ep2, _ = self.create_episode("第二集", "第二集原文", 90)
        ep3, project = self.create_episode("第三集", "第三集原文", 45)
        eps = self.episodes(project)
        self.assertEqual([e["no"] for e in eps], [1, 2, 3])
        self.assertEqual(len({e["id"] for e in eps}), 3)
        self.assertEqual((ep2["title"], ep2["source_text"],
                          float(ep2["duration_target_s"])),
                         ("第二集", "第二集原文", 90.0))
        self.assertEqual(float(ep3["duration_target_s"]), 45.0)
        for stage in EPISODE_STAGES:
            self.assertIn(stage, ep3["stages"])

    def test_create_with_empty_title_gets_default_title(self):
        ep2, _ = self.create_episode("", "")
        self.assertTrue(str(ep2["title"]).strip())

    def test_update_episode_renames_and_edits(self):
        ep2, _ = self.create_episode("第二集", "旧原文", 60)
        project = self.fresh(studio_store.update_episode(
            self.pid, ep2["id"],
            {"title": "决战之夜", "source_text": "新原文",
             "duration_target_s": 120}))
        ep = self.ep(ep2["id"], project)
        self.assertEqual(ep["title"], "决战之夜")
        self.assertEqual(ep["source_text"], "新原文")
        self.assertEqual(float(ep["duration_target_s"]), 120.0)
        self.assertEqual(ep["no"], 2)

    def test_reorder_renumbers_no(self):
        ep_a = self.active()
        ep2, _ = self.create_episode("第二集", "")
        ep3, _ = self.create_episode("第三集", "")
        project = self.fresh(studio_store.reorder_episodes(
            self.pid, [ep3["id"], ep_a["id"], ep2["id"]]))
        eps = self.episodes(project)
        self.assertEqual([e["id"] for e in eps],
                         [ep3["id"], ep_a["id"], ep2["id"]])
        self.assertEqual([e["no"] for e in eps], [1, 2, 3])
        # 排序不动当前集
        self.assertEqual(project["active_episode_id"], ep_a["id"])

    def test_delete_requires_confirm(self):
        ep2, _ = self.create_episode("第二集", "")
        with self.assertRaises(StudioError):
            studio_store.delete_episode(self.pid, ep2["id"], False)
        self.assertEqual(len(self.episodes()), 2)
        project = self.fresh(
            studio_store.delete_episode(self.pid, ep2["id"], True))
        self.assertEqual([e["no"] for e in self.episodes(project)], [1])

    def test_delete_renumbers_remaining(self):
        self.create_episode("第二集", "")
        ep3, _ = self.create_episode("第三集", "")
        ep2 = self.episodes()[1]
        project = self.fresh(
            studio_store.delete_episode(self.pid, ep2["id"], True))
        eps = self.episodes(project)
        self.assertEqual([e["id"] for e in eps],
                         [eps[0]["id"], ep3["id"]])
        self.assertEqual([e["no"] for e in eps], [1, 2])

    def test_last_episode_cannot_be_deleted(self):
        ep_a = self.active()
        with self.assertRaises(StudioError):
            studio_store.delete_episode(self.pid, ep_a["id"], True)
        self.assertEqual(len(self.episodes()), 1)
        self.assertEqual(self.active()["id"], ep_a["id"])

    def test_delete_active_episode_leaves_valid_active(self):
        ep_a = self.active()
        ep2, _ = self.create_episode("第二集", "")
        ep3, _ = self.create_episode("第三集", "")
        self.write_script(ep_a["id"], "A集剧本")
        self.write_script(ep3["id"], "C集剧本")
        self.activate(ep2["id"])
        project = self.fresh(
            studio_store.delete_episode(self.pid, ep2["id"], True))
        remaining = self.episodes(project)
        self.assertEqual(len(remaining), 2)
        self.assertIn(project["active_episode_id"],
                      [e["id"] for e in remaining])
        # 镜像跟着新当前集走
        new_active = self.active(project)
        self.assertEqual(project["stages"]["script"]["content"],
                         new_active["stages"]["script"]["content"])
        self.assertIn(project["stages"]["script"]["content"],
                      ("A集剧本", "C集剧本"))

    def test_unknown_episode_rejected(self):
        with self.assertRaises(StudioError):
            studio_store.activate_episode(self.pid, "no-such-episode")
        with self.assertRaises(StudioError):
            studio_store.update_episode(self.pid, "no-such-episode",
                                        {"title": "x"})
        with self.assertRaises(StudioError):
            studio_store.delete_episode(self.pid, "no-such-episode", True)


class SplitSourceTests(EpisodeBase):
    def _set_source(self, text):
        studio_store.update_project(self.pid, {"source_text": text})

    def test_split_by_episode_marker(self):
        self._set_source(
            "第1集 开端\n外卖员接到来自未来的订单。\n"
            "第2集 转折\n他决定去见下单的人。")
        project = self.fresh(studio_store.split_source(
            self.pid, mode="marker", marker="", paragraphs_per_episode=1,
            append=False))
        eps = self.episodes(project)
        self.assertEqual(len(eps), 2)
        self.assertEqual([e["no"] for e in eps], [1, 2])
        self.assertIn("开端", eps[0]["title"])
        self.assertIn("转折", eps[1]["title"])
        self.assertIn("来自未来的订单", eps[0]["source_text"])
        self.assertNotIn("下单的人", eps[0]["source_text"])
        self.assertIn("下单的人", eps[1]["source_text"])
        self.assertNotIn("来自未来的订单", eps[1]["source_text"])
        self.assertIn(project["active_episode_id"], [e["id"] for e in eps])

    def test_split_by_paragraphs(self):
        self._set_source("第一段。\n\n第二段。\n\n第三段。\n\n第四段。")
        project = self.fresh(studio_store.split_source(
            self.pid, mode="paragraph", marker="",
            paragraphs_per_episode=2, append=False))
        eps = self.episodes(project)
        self.assertEqual(len(eps), 2)
        self.assertEqual([e["no"] for e in eps], [1, 2])
        self.assertIn("第一段", eps[0]["source_text"])
        self.assertIn("第二段", eps[0]["source_text"])
        self.assertNotIn("第三段", eps[0]["source_text"])
        self.assertIn("第三段", eps[1]["source_text"])
        self.assertIn("第四段", eps[1]["source_text"])

    def test_split_append_keeps_existing_episodes(self):
        ep_a = self.active()
        self.write_script(ep_a["id"], "A集剧本")
        self._set_source("第1集 开端\n甲。\n第2集 转折\n乙。")
        project = self.fresh(studio_store.split_source(
            self.pid, mode="marker", marker="", paragraphs_per_episode=1,
            append=True))
        eps = self.episodes(project)
        self.assertEqual(len(eps), 3)
        self.assertEqual([e["no"] for e in eps], [1, 2, 3])
        # 原有集及其产物保留
        self.assertEqual(self.ep(ep_a["id"], project)["stages"]["script"]["content"],
                         "A集剧本")

    def test_split_without_marker_errors_and_keeps_episodes(self):
        self._set_source("就是一段没有集标记的原文，讲一个外卖员的故事。")
        with self.assertRaises(StudioError):
            studio_store.split_source(
                self.pid, mode="marker", marker="",
                paragraphs_per_episode=1, append=False)
        self.assertEqual(len(self.episodes()), 1)

    def test_split_empty_source_errors(self):
        self._set_source("")
        with self.assertRaises(StudioError):
            studio_store.split_source(
                self.pid, mode="paragraph", marker="",
                paragraphs_per_episode=2, append=False)
        self.assertEqual(len(self.episodes()), 1)


class LegacyApiCompatTests(EpisodeBase):
    def test_set_stage_without_episode_id_writes_active(self):
        ep_a = self.active()
        ep_b, _ = self.create_episode("第二集", "")
        self.activate(ep_b["id"])
        project = studio_store.set_stage(
            self.pid, "script", {"content": "当前集剧本", "status": "done"})
        self.assertEqual(self.ep(ep_b["id"], project)["stages"]["script"]["content"],
                         "当前集剧本")
        self.assertEqual(self.ep(ep_a["id"], project)["stages"]["script"]["content"],
                         "")
        self.assertEqual(project["stages"]["script"]["content"], "当前集剧本")
        # 切回 A 后不带 episode_id 写的是 A
        self.activate(ep_a["id"])
        project = studio_store.set_stage(
            self.pid, "script", {"content": "A集剧本", "status": "done"})
        self.assertEqual(self.ep(ep_a["id"], project)["stages"]["script"]["content"],
                         "A集剧本")
        self.assertEqual(self.ep(ep_b["id"], project)["stages"]["script"]["content"],
                         "当前集剧本")

    def test_stage_started_finished_support_episode_id(self):
        ep_a = self.active()
        ep_b, _ = self.create_episode("第二集", "")
        studio_store.stage_started(self.pid, "script", "novel-to-script",
                                   episode_id=ep_b["id"])
        project = studio_store.stage_finished(
            self.pid, "script", content="B集剧本", episode_id=ep_b["id"])
        self.assertEqual(self.ep(ep_b["id"], project)["stages"]["script"]["content"],
                         "B集剧本")
        self.assertEqual(self.ep(ep_b["id"], project)["stages"]["script"]["status"],
                         "done")
        self.assertEqual(self.ep(ep_a["id"], project)["stages"]["script"]["content"],
                         "")


class EpisodeApiTests(EpisodeBase):
    """HTTP 面：/episodes CRUD、reorder、activate、/source/split。

    响应形状宽容解析（project/episode/episodes 任一），但落盘结果以
    store 回读为准断言。
    """

    def setUp(self):
        super().setUp()
        from fastapi import FastAPI
        from fastapi.testclient import TestClient

        from app import routes_studio_projects
        app = FastAPI()
        app.include_router(routes_studio_projects.router)
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        self.base = f"/api/studio/projects/{self.pid}"

    def test_episodes_http_crud_reorder_activate_split(self):
        # 列表：默认一集
        res = self.client.get(f"{self.base}/episodes")
        self.assertEqual(res.status_code, 200, res.text)
        payload = res.json()
        listed = (payload.get("episodes")
                  or (payload.get("project") or {}).get("episodes") or [])
        self.assertEqual(len(listed), 1)
        ep_a = listed[0]

        # 新建
        res = self.client.post(f"{self.base}/episodes", json={
            "title": "第二集", "source_text": "第二集原文",
            "duration_target_s": 90})
        self.assertIn(res.status_code, (200, 201), res.text)
        eps = self.episodes()
        self.assertEqual([e["no"] for e in eps], [1, 2])
        ep_b = eps[1]
        self.assertEqual(ep_b["title"], "第二集")

        # 改名
        res = self.client.put(f"{self.base}/episodes/{ep_b['id']}",
                              json={"title": "决战之夜"})
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(self.ep(ep_b["id"])["title"], "决战之夜")

        # 切集
        res = self.client.post(f"{self.base}/episodes/{ep_b['id']}/activate",
                               json={})
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()["active_episode_id"], ep_b["id"])
        self.assertEqual(self.fresh()["active_episode_id"], ep_b["id"])

        # 排序
        order = [ep_b["id"], ep_a["id"]]
        res = self.client.post(f"{self.base}/episodes/reorder",
                               json={"order_ids": order})
        self.assertEqual(res.status_code, 200, res.text)
        eps = self.episodes()
        self.assertEqual([e["id"] for e in eps], order)
        self.assertEqual([e["no"] for e in eps], [1, 2])

        # 删除需 confirm：不带 confirm 应被拒且集还在
        res = self.client.delete(f"{self.base}/episodes/{ep_a['id']}")
        self.assertGreaterEqual(res.status_code, 400, res.text)
        self.assertEqual(len(self.episodes()), 2)
        res = self.client.request(
            "DELETE", f"{self.base}/episodes/{ep_a['id']}",
            params={"confirm": "true"}, json={"confirm": True})
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual([e["id"] for e in self.episodes()], [ep_b["id"]])

        # 原文切分（append 到现有一集之后）
        studio_store.update_project(self.pid, {
            "source_text": "第1集 开端\n甲。\n第2集 转折\n乙。"})
        res = self.client.post(f"{self.base}/source/split", json={
            "mode": "marker", "marker": "", "paragraphs_per_episode": 1,
            "append": True})
        self.assertEqual(res.status_code, 200, res.text)
        eps = self.episodes()
        self.assertEqual(len(eps), 3)
        self.assertIn("开端", eps[1]["title"])
        self.assertIn("转折", eps[2]["title"])


if __name__ == "__main__":
    unittest.main()
