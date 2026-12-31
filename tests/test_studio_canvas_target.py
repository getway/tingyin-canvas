# -*- coding: utf-8 -*-
"""导演台同步可选目标画布 + 双项目同画布返回入口（2026-12-22 P1）。

同步弹窗三选一（当前绑定/新建/已有画布）走 sync_to_canvas 的
target_canvas_id / create_new；双项目同画布时 find_all_by_canvas
列全部项目（顶栏返回菜单），find_by_canvas 保持首个兼容。
"""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app import config, studio_run, studio_store
from app.studio_store import StudioError
from tests.test_studio_longvideo_grouping import make_project


class CanvasTargetBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = patch.object(config, "DATA_DIR", Path(self.tmp.name))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.canvases = {}
        self.counter = 0

        def new_canvas(title=""):
            self.counter += 1
            canvas = {"id": f"c{self.counter}", "title": title,
                      "nodes": [], "connections": [],
                      "settings": {"h3Tidy": True}}
            self.canvases[canvas["id"]] = canvas
            return canvas

        def load_canvas(cid):
            if cid not in self.canvases:
                raise KeyError(cid)
            return self.canvases[cid]

        for name, fn in (("new_canvas", new_canvas),
                         ("load_canvas", load_canvas),
                         ("save_canvas", lambda c: c)):
            p = patch.object(studio_run.canvas_store, name, fn)
            p.start()
            self.addCleanup(p.stop)
        self.a = make_project("长视频甲", "林晚", 3)
        self.b = make_project("长视频乙", "沈舟", 2)


class SyncTargetTests(CanvasTargetBase):
    def test_sync_into_existing_canvas_rebinds_and_idempotent(self):
        out_a = studio_run.sync_to_canvas(self.a)
        shared = out_a["canvas_id"]
        # 乙选已有画布（甲那张）同步：改绑、整块在甲下方、单独成组
        out_b = studio_run.sync_to_canvas(self.b, target_canvas_id=shared)
        self.assertEqual(out_b["canvas_id"], shared)
        self.assertEqual(studio_store.get_project(self.b)["canvas_id"], shared)
        canvas = self.canvases[shared]
        nodes_a = [n for n in canvas["nodes"]
                   if n["studioRef"]["project_id"] == self.a]
        nodes_b = [n for n in canvas["nodes"]
                   if n["studioRef"]["project_id"] == self.b]
        self.assertTrue(nodes_a and nodes_b)
        self.assertGreaterEqual(min(n["y"] for n in nodes_b),
                                max(n["y"] + n["h"] for n in nodes_a))
        groups = {g["studioProjectId"]: set(g["nodeIds"])
                  for g in canvas["settings"]["canvasGroups"]}
        self.assertEqual(groups[self.a], {n["id"] for n in nodes_a})
        self.assertEqual(groups[self.b], {n["id"] for n in nodes_b})
        # 重复同步同一目标：节点数不增（幂等）
        total = len(canvas["nodes"])
        studio_run.sync_to_canvas(self.b, target_canvas_id=shared)
        studio_run.sync_to_canvas(self.a)
        self.assertEqual(len(canvas["nodes"]), total)

    def test_create_new_rebinds_and_keeps_old_canvas(self):
        first = studio_run.sync_to_canvas(self.a)["canvas_id"]
        old_total = len(self.canvases[first]["nodes"])
        out = studio_run.sync_to_canvas(self.a, create_new=True)
        self.assertNotEqual(out["canvas_id"], first)
        self.assertEqual(studio_store.get_project(self.a)["canvas_id"],
                         out["canvas_id"])
        self.assertEqual(len(self.canvases[first]["nodes"]), old_total)
        self.assertEqual(len(self.canvases[out["canvas_id"]]["nodes"]),
                         old_total)

    def test_invalid_target_404_and_binding_unchanged(self):
        first = studio_run.sync_to_canvas(self.a)["canvas_id"]
        with self.assertRaises(StudioError) as ctx:
            studio_run.sync_to_canvas(self.a, target_canvas_id="nope")
        self.assertEqual(ctx.exception.status, 404)
        self.assertEqual(studio_store.get_project(self.a)["canvas_id"], first)
        self.assertEqual(len(self.canvases), 1)  # 不静默新建

    def test_new_and_target_conflict_rejected(self):
        with self.assertRaises(StudioError):
            studio_run.sync_to_canvas(self.a, target_canvas_id="c1",
                                      create_new=True)


class FindAllByCanvasTests(CanvasTargetBase):
    def test_two_projects_same_canvas_listed(self):
        shared = studio_run.sync_to_canvas(self.a)["canvas_id"]
        studio_run.sync_to_canvas(self.b, target_canvas_id=shared)
        rows = studio_store.find_all_by_canvas(shared)
        self.assertEqual([r["id"] for r in rows], [self.a, self.b])
        self.assertEqual([r["title"] for r in rows], ["长视频甲", "长视频乙"])
        self.assertEqual(studio_store.find_by_canvas(shared)["id"], self.a)
        self.assertEqual(studio_store.find_all_by_canvas("nope"), [])
        self.assertIsNone(studio_store.find_by_canvas("nope"))


if __name__ == "__main__":
    unittest.main()
