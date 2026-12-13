# -*- coding: utf-8 -*-
"""画布索引 / 损坏画布 / 单实例锁 / 任务落盘的回归用例（标准库 unittest）。

覆盖这次优化的四件事：
  * 列表接口读索引摘要，结果与「全量解析」一致；索引删掉能重建；外部改写文件后自动跟上；
  * 读不出 JSON 的画布不静默消失：进 `corrupt` 清单，可从备份修复，好的画布不许被覆盖；
  * 写盘临时名唯一、先 fsync 再换名，不留临时文件；
  * 单实例锁只有「那个 pid 还在监听那个端口」才算占用（陈旧锁、pid 复用都不误伤）。

不碰真实数据：每个用例把 `config` 的目录指到自己的临时目录，跑完还原。
运行：python -m unittest tests.test_canvas_index
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from fastapi import HTTPException  # noqa: E402

from app import (asset_query, canvas_index, canvas_store, config, instance_lock,  # noqa: E402
                  routes_canvas, tasks)


class _TempDirs(unittest.TestCase):
    """把画布 / 任务 / 数据根指到临时目录，测试结束还原。"""

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="canvas_index_test_"))
        self.patches = [
            mock.patch.object(config, "HOME_ROOT", self.tmp),
            mock.patch.object(config, "DATA_DIR", self.tmp / "data"),
            mock.patch.object(config, "CANVAS_DIR", self.tmp / "data" / "canvases"),
            mock.patch.object(config, "BACKUP_DIR", self.tmp / "data" / "canvases" / "_backups"),
            mock.patch.object(config, "VERSION_DIR", self.tmp / "data" / "canvases" / "_versions"),
            mock.patch.object(config, "LOG_DIR", self.tmp / "logs"),
            mock.patch.object(config, "TASK_DIR", self.tmp / "data" / "tasks"),
        ]
        for patcher in self.patches:
            patcher.start()
        config.CANVAS_DIR.mkdir(parents=True, exist_ok=True)

    def tearDown(self) -> None:
        for patcher in reversed(self.patches):
            patcher.stop()

    def make(self, title: str = "测试画布") -> dict:
        return canvas_store.new_canvas(title=title, kind="h3")

    def titles(self, rows: list[dict]) -> set[str]:
        return {str(row.get("title")) for row in rows}


class CanvasIndexTests(_TempDirs):
    def test_list_matches_full_scan(self):
        for title in ("甲", "乙", "丙"):
            self.make(title)
        listed = canvas_store.list_canvases()
        self.assertEqual(self.titles(listed), {"甲", "乙", "丙"})
        # 索引给出的摘要与「老老实实全量解析」逐条一致
        full = {item["id"]: canvas_store.record(item)
                for item in canvas_store.iter_canvases(False)}
        indexed = {row["id"]: row for row in canvas_index.records(canvas_store.record)}
        self.assertEqual(indexed, full)
        self.assertTrue(canvas_index.index_path().is_file())

    def test_unchanged_files_are_not_reparsed(self):
        self.make("不动的画布")
        canvas_store.list_canvases()
        with mock.patch.object(canvas_index, "_read_entry",
                               side_effect=AssertionError("没变过的文件不该重新解析")):
            self.assertEqual(len(canvas_store.list_canvases()), 1)

    def test_external_rewrite_is_picked_up(self):
        canvas = self.make("原标题")
        canvas_store.list_canvases()
        path = canvas_store.canvas_path(canvas["id"])
        data = json.loads(path.read_text(encoding="utf-8"))
        data["title"] = "手改过的新标题（长度也变了）"
        path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        self.assertEqual(self.titles(canvas_store.list_canvases()), {"手改过的新标题（长度也变了）"})

    def test_index_rebuilds_after_deletion(self):
        self.make("甲")
        self.make("乙")
        canvas_store.list_canvases()
        canvas_index.reset_for_tests()
        self.assertFalse(canvas_index.index_path().is_file())
        self.assertEqual(self.titles(canvas_store.list_canvases()), {"甲", "乙"})
        self.assertTrue(canvas_index.index_path().is_file())

    def test_deleted_file_leaves_index(self):
        canvas = self.make("会被删掉的")
        self.make("留下的")
        canvas_store.list_canvases()
        canvas_store.canvas_path(canvas["id"]).unlink()
        self.assertEqual(self.titles(canvas_store.list_canvases()), {"留下的"})

    def test_trash_cleanup_still_works(self):
        canvas = self.make("过期的回收站画布")
        canvas_store.soft_delete(canvas["id"])
        stale = canvas_store.load_canvas_any(canvas["id"])
        stale["deleted_at"] = canvas_store.now_ms() - canvas_store.TRASH_RETENTION_MS - 1000
        canvas_store.save_canvas(stale)
        canvas_store.cleanup_trash()
        self.assertFalse(canvas_store.canvas_path(canvas["id"]).is_file())
        self.assertEqual(canvas_store.list_deleted(), [])


class CorruptCanvasTests(_TempDirs):
    def _break(self, canvas: dict) -> Path:
        path = canvas_store.canvas_path(canvas["id"])
        path.write_bytes(b"\0" * 128)            # 掉电后 NTFS 上真实出现过的形态
        return path

    def test_corrupt_file_is_reported_not_dropped(self):
        good = self.make("好的")
        bad = self.make("坏的")
        self._break(bad)
        rows = canvas_store.corrupt_canvases()
        self.assertEqual([row["file"] for row in rows], [f"{bad['id']}.json"])
        self.assertEqual(self.titles(canvas_store.list_canvases()), {"好的"})
        listing = routes_canvas.list_canvases("")
        self.assertEqual([row["id"] for row in listing["corrupt"]], [bad["id"]])
        self.assertEqual(self.titles(listing["canvases"]), {"好的"})
        self.assertTrue(canvas_store.canvas_path(good["id"]).is_file())

    def test_repair_restores_from_backup_and_keeps_evidence(self):
        canvas = self.make("待修复")
        canvas["nodes"] = [{"id": "n1", "type": "image"}]
        canvas_store.save_canvas(canvas)          # 第一次保存：备份里是空画布
        canvas["nodes"] = canvas["nodes"] + [{"id": "n2", "type": "image"}]
        canvas_store.save_canvas(canvas)          # 第二次保存：备份里是含 n1 的那一版
        self._break(canvas)
        fixed = canvas_store.repair_canvas(canvas["id"])
        self.assertEqual(fixed["id"], canvas["id"])
        # 备份是「写入前」的快照：恢复到最近一次保存之前，最近那次保存的内容找不回来
        self.assertEqual([node["id"] for node in fixed["nodes"]], ["n1"])
        self.assertEqual(canvas_store.corrupt_canvases(), [])
        self.assertIn(fixed["id"], {row["id"] for row in canvas_store.list_canvases()})
        evidence = list(config.CANVAS_DIR.glob("_*.corrupt-*.json"))
        self.assertEqual(len(evidence), 1, "坏文件要留证，不能删")
        self.assertEqual(evidence[0].read_bytes(), b"\0" * 128)

    def test_repair_refuses_healthy_canvas(self):
        canvas = self.make("好的")
        with self.assertRaises(HTTPException) as ctx:
            routes_canvas.repair_canvas(canvas["id"])
        self.assertEqual(ctx.exception.status_code, 409)

    def test_repair_without_backup_is_409(self):
        canvas = self.make("没备份的")
        self._break(canvas)
        with self.assertRaises(HTTPException) as ctx:
            canvas_store.repair_canvas(canvas["id"])
        self.assertEqual(ctx.exception.status_code, 409)


class DurableWriteTests(_TempDirs):
    def test_atomic_write_roundtrips_without_tmp(self):
        target = config.CANVAS_DIR / "probe.json"
        canvas_store._atomic_write(target, {"a": 1, "中文": "值"})
        self.assertEqual(json.loads(target.read_text(encoding="utf-8")), {"a": 1, "中文": "值"})
        self.assertEqual(list(config.CANVAS_DIR.glob("*.tmp")), [])

    def test_task_persist_is_valid_under_concurrency(self):
        from app import diag

        task = {"id": "task_probe", "status": "queued", "events": []}
        errors: list[BaseException] = []
        before = len(diag.recent(200))

        def hammer() -> None:
            for _ in range(20):
                try:
                    tasks._persist(dict(task))
                except BaseException as exc:  # noqa: BLE001 - 用例里要看见任何异常
                    errors.append(exc)

        threads = [threading.Thread(target=hammer) for _ in range(8)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(errors, [])
        saved = json.loads((config.TASK_DIR / "task_probe.json").read_text(encoding="utf-8"))
        self.assertEqual(saved["id"], "task_probe")
        self.assertEqual(list(config.TASK_DIR.glob("*.tmp")), [], "并发写不能留下临时文件")
        lost = [row for row in diag.recent(200)[:max(0, len(diag.recent(200)) - before)]
                if row["where"] == "tasks.persist"]
        self.assertEqual(lost, [], "并发落盘不该有写失败的降级记录")


class InstanceLockTests(_TempDirs):
    def tearDown(self) -> None:
        instance_lock.release()        # 先放锁，再还原 config 目录（否则会读到真实数据根）
        super().tearDown()

    def test_acquire_writes_and_release_removes(self):
        with mock.patch.object(instance_lock.procutil, "listening_pids", return_value=[]):
            held = instance_lock.acquire(3200, "127.0.0.1")
        self.assertEqual(held["pid"], os.getpid())
        self.assertEqual(held["port"], 3200)
        self.assertTrue(instance_lock.path().is_file())
        instance_lock.release()
        self.assertFalse(instance_lock.path().is_file())

    def test_live_instance_blocks_second_start(self):
        instance_lock.path().write_text(json.dumps({"pid": 4242, "port": 3200}), encoding="utf-8")
        with mock.patch.object(instance_lock.procutil, "listening_pids", return_value=[4242]):
            with self.assertRaises(instance_lock.LockHeld) as ctx:
                instance_lock.acquire(3201, "127.0.0.1")
        self.assertIn("4242", str(ctx.exception))
        self.assertEqual(json.loads(instance_lock.path().read_text(encoding="utf-8"))["pid"], 4242)

    def test_stale_lock_is_taken_over(self):
        instance_lock.path().write_text(json.dumps({"pid": 4242, "port": 3200}), encoding="utf-8")
        with mock.patch.object(instance_lock.procutil, "listening_pids", return_value=[9999]):
            held = instance_lock.acquire(3201, "127.0.0.1")
        self.assertEqual(held["pid"], os.getpid())

    def test_pid_reuse_on_another_program_does_not_block(self):
        instance_lock.path().write_text(json.dumps({"pid": 4242, "port": 3200}), encoding="utf-8")
        with mock.patch.object(instance_lock.procutil, "listening_pids", return_value=[7777]):
            self.assertEqual(instance_lock.holder(), {})

    def test_env_override_skips_lock(self):
        with mock.patch.dict(os.environ, {"SIMPLE_ALLOW_MULTI_INSTANCE": "1"}):
            self.assertEqual(instance_lock.acquire(3200), {})
        self.assertFalse(instance_lock.path().is_file())

    def test_release_leaves_other_process_lock_alone(self):
        instance_lock.path().write_text(json.dumps({"pid": 4242, "port": 3200}), encoding="utf-8")
        instance_lock.release()
        self.assertTrue(instance_lock.path().is_file())


class AssetRefIndexTests(_TempDirs):
    """资产引用统计走增量索引：结果与「全量解析」一致，画布变了要跟上。"""

    def _canvas_with(self, title: str, urls: list[str]) -> dict:
        canvas = self.make(title)
        canvas["nodes"] = [{"id": f"n{i}", "type": "image", "images": [{"url": url}]}
                           for i, url in enumerate(urls)]
        canvas_store.save_canvas(canvas)
        return canvas

    def test_counts_and_usage_match_full_scan(self):
        first = self._canvas_with("甲", ["/assets/input/a.png", "/assets/input/b.png"])
        second = self._canvas_with("乙", ["/assets/input/a.png"])
        counts = asset_query.ref_counts()
        self.assertEqual(counts.get("/assets/input/a.png"), 2)
        self.assertEqual(counts.get("/assets/input/b.png"), 1)
        rows = asset_query.usage({"url": "/assets/input/a.png", "meta": {}})
        self.assertEqual({row["canvas_id"] for row in rows}, {first["id"], second["id"]})
        legacy: dict[str, int] = {}
        for canvas in canvas_store.iter_canvases(False):
            for node in canvas.get("nodes") or []:
                for url in asset_query.collect_urls(node):
                    legacy[url] = legacy.get(url, 0) + 1
        self.assertEqual(counts, legacy)

    def test_index_follows_saves_and_external_edits(self):
        canvas = self._canvas_with("甲", ["/assets/input/a.png"])
        self.assertEqual(asset_query.ref_counts().get("/assets/input/a.png"), 1)
        canvas["nodes"].append({"id": "n9", "type": "image",
                                "images": [{"url": "/assets/input/c.png"}]})
        canvas_store.save_canvas(canvas)
        self.assertEqual(asset_query.ref_counts().get("/assets/input/c.png"), 1)
        path = canvas_store.canvas_path(canvas["id"])
        data = json.loads(path.read_text(encoding="utf-8"))
        data["nodes"] = [{"id": "n1", "type": "image", "images": [{"url": "/assets/input/z.png"}]}]
        path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        counts = asset_query.ref_counts()
        self.assertEqual(counts.get("/assets/input/z.png"), 1)
        self.assertNotIn("/assets/input/a.png", counts)

    def test_trashed_canvas_is_not_counted(self):
        canvas = self._canvas_with("甲", ["/assets/input/a.png"])
        canvas_store.soft_delete(canvas["id"])
        self.assertNotIn("/assets/input/a.png", asset_query.ref_counts())


class TaskLimitTests(unittest.TestCase):
    """同时在跑的任务有上限：超限回 429，收尾后又能提交，计数不泄漏。"""

    def test_second_submit_is_rejected_while_first_runs(self):
        gate = threading.Event()
        started = threading.Event()

        def fake_run(task_id: str, request: dict) -> None:
            started.set()
            gate.wait(5)

        with mock.patch.object(tasks, "_run", fake_run), \
             mock.patch.object(tasks, "MAX_ACTIVE", 1), \
             mock.patch.object(tasks, "_persist", lambda task: None):
            first = tasks.submit({"type": "comfy"})
            self.assertTrue(started.wait(5), "第一条任务没起来")
            with self.assertRaises(HTTPException) as ctx:
                tasks.submit({"type": "comfy"})
            self.assertEqual(ctx.exception.status_code, 429)
            gate.set()
            for _ in range(100):
                if tasks._ACTIVE == 0:
                    break
                threading.Event().wait(0.05)
            self.assertEqual(tasks._ACTIVE, 0, "线程收尾后计数要归零")
            again = tasks.submit({"type": "comfy"})
            self.assertNotEqual(again["task_id"], first["task_id"])
            gate.set()
            for _ in range(100):
                if tasks._ACTIVE == 0:
                    break
                threading.Event().wait(0.05)
            self.assertEqual(tasks._ACTIVE, 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
