# -*- coding: utf-8 -*-
"""创作台机器硬门：四视图 / 分镜校验打回 / 质检前置 / 锁约束 / 自动重试。"""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app import (config, studio_gates, studio_queue, studio_run, studio_store)
from app.studio_store import StudioError

GOOD_BOARD = (
    "镜1 | 中景 | 固定 | 素素画面左侧面朝右 | 素素垂云髻月白曲裾在竹榻睁眼→撑身坐起 | 开场 | 素素「这是哪」 | 5 | 资产:素素,竹屋内\n"
    "镜2 | 近景 | 推镜 | 易小川画面右侧面朝左与素素相距两步 | 易小川玄青深衣推门→停步凝视 | 接上镜素素视线方向 | 易小川「素素」 | 5 | 资产:易小川,素素,竹屋内\n"
    "镜3 | 全景 | 跟拍 | 两人并肩画面中央背朝镜头 | 月白曲裾素素与玄青深衣易小川携手走出竹屋→沿山道远行 | 尾帧背影承接 |  | 5 | 资产:易小川,素素,竹屋内")
GOOD_SCRIPT = ("## 场1 竹屋 · 晨\n人物：素素、易小川\n"
               "动作：素素睁眼，易小川推门而入\n台词：素素「这是哪」")


class GatesBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = patch.object(config, "DATA_DIR", Path(self.tmp.name))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.pid = studio_store.create_project(
            "神话续写", "idea", "素素没死被救活")["id"]
        studio_store.set_locks(self.pid, {
            "genre": "古装武侠", "aspect": "9:16", "style": "写实古装",
            "model": "h3", "seam": "tail-frame", "duration_s": 15,
            "max_shots": 3, "genre_pack": "combat"}, confirm=True)
        studio_store.set_stage(self.pid, "script",
                               {"content": GOOD_SCRIPT, "status": "done"})
        studio_store.set_stage(self.pid, "asset", {
            "content": "x", "status": "done", "items": [
                {"id": "a1", "kind": "角色", "name": "素素",
                 "anchor": "垂云髻，月白曲裾", "prompt": "定妆",
                 "image_url": "", "node_id": ""},
                {"id": "a2", "kind": "角色", "name": "易小川",
                 "anchor": "玄青深衣", "prompt": "定妆",
                 "image_url": "", "node_id": ""},
                {"id": "a3", "kind": "场景", "name": "竹屋内",
                 "anchor": "竹榻晨光", "prompt": "全景",
                 "image_url": "", "node_id": ""}]})

    def complete_all_views(self):
        project = studio_store.get_project(self.pid)
        for item in project["stages"]["asset"]["items"]:
            item["views"] = {
                v: {"url": f"/o/{item['id']}-{v}.png", "status": "done"}
                for v in studio_gates.required_views(item["kind"])}
            item["image_url"] = next(iter(item["views"].values()))["url"]
        studio_store.set_stage(self.pid, "asset", {
            "content": "x", "status": "done",
            "items": project["stages"]["asset"]["items"]})


class LockGateTests(GatesBase):
    def test_illegal_genre_pack_errors_not_silent(self):
        with self.assertRaises(StudioError) as ctx:
            studio_store.set_locks(self.pid, {"genre_pack": "genre-real"})
        self.assertIn("不合法", str(ctx.exception))

    def test_illegal_aspect_and_duration_error(self):
        with self.assertRaises(StudioError):
            studio_store.set_locks(self.pid, {"aspect": "2:1"})
        with self.assertRaises(StudioError):
            studio_store.set_locks(self.pid, {"duration_s": "abc"})

    def test_max_shots_from_lock(self):
        project = studio_store.get_project(self.pid)
        self.assertEqual(studio_gates.max_shots(project), 3)


class BoardGateTests(GatesBase):
    def test_good_board_passes(self):
        project = studio_store.get_project(self.pid)
        items = studio_run.parse_board(GOOD_BOARD)
        self.assertEqual(len(items), 3)
        self.assertEqual(items[0]["blocking"], "素素画面左侧面朝右")
        self.assertEqual(items[0]["action_start"],
                         "素素垂云髻月白曲裾在竹榻睁眼")
        self.assertEqual(studio_gates.board_issues(project, items), [])

    def test_missing_fields_dialogue_and_cap_flagged(self):
        project = studio_store.get_project(self.pid)
        bad = studio_run.parse_board(
            "镜1 | 中景 | 固定 |  | 走 |  | 素素「" + "话" * 40 + "」 | 3 | 资产:素素\n"
            + GOOD_BOARD)
        issues = studio_gates.board_issues(project, bad)
        joined = "；".join(issues)
        self.assertIn("镜数 4 超过立项锁上限 3", joined)
        self.assertIn("缺站位", joined)
        self.assertIn("说不完", joined)

    def test_board_run_rewrites_then_passes(self):
        replies = iter(["镜1 | 中景 | 固定 | 走 | 台词 | 5 | 资产:素素",
                        GOOD_BOARD])

        async def fake_collect(agent, prompt, model):
            return next(replies)
        with patch.object(studio_run, "_pick_agent",
                          lambda: ({"id": "x"}, "m")), \
             patch.object(studio_run, "_collect", fake_collect):
            project = studio_run.run_text_stage(self.pid, "board")
        self.assertEqual(project["stages"]["board"]["status"], "done")
        self.assertEqual(len(project["stages"]["board"]["items"]), 3)

    def test_board_run_stops_after_two_rewrites(self):
        async def fake_collect(agent, prompt, model):
            return "镜1 | 中景 | 固定 | 走 | 台词 | 5 | 资产:素素"
        with patch.object(studio_run, "_pick_agent",
                          lambda: ({"id": "x"}, "m")), \
             patch.object(studio_run, "_collect", fake_collect):
            with self.assertRaises(StudioError) as ctx:
                studio_run.run_text_stage(self.pid, "board")
        self.assertIn("停在本阶段", str(ctx.exception))
        project = studio_store.get_project(self.pid)
        self.assertEqual(project["stages"]["board"]["status"], "failed")

    def test_script_self_check_rewrite(self):
        replies = iter(["没有场头的散文，只有旁白解释剧情。" * 3, GOOD_SCRIPT])

        async def fake_collect(agent, prompt, model):
            return next(replies)
        with patch.object(studio_run, "_pick_agent",
                          lambda: ({"id": "x"}, "m")), \
             patch.object(studio_run, "_collect", fake_collect):
            project = studio_run.run_text_stage(self.pid, "script")
        self.assertIn("场1", project["stages"]["script"]["content"])


class AssetGateTests(GatesBase):
    def test_missing_views_listed(self):
        project = studio_store.get_project(self.pid)
        issues = studio_gates.asset_gate_issues(project)
        self.assertTrue(any("素素" in i and "面部特写" in i for i in issues))
        self.assertTrue(any("竹屋内" in i and "细节特写" in i for i in issues))

    def test_shot_enqueue_blocked_until_views_complete(self):
        items = studio_run.parse_board(GOOD_BOARD)
        studio_store.set_stage(self.pid, "board",
                               {"content": GOOD_BOARD, "status": "done",
                                "items": items})
        with patch.object(studio_queue, "_ensure_worker", lambda: None):
            with self.assertRaises(StudioError) as ctx:
                studio_queue.enqueue(self.pid, "shot")
        self.assertIn("资产视图未齐", str(ctx.exception))
        self.complete_all_views()
        with patch.object(studio_queue, "_ensure_worker", lambda: None), \
             patch.object(studio_queue, "_submit_gen",
                          lambda payload: {"id": "t1"}):
            out = studio_queue.enqueue(self.pid, "shot")
        self.assertEqual(out["counts"]["running"], 1)
        self.assertIn("progress", out)

    def test_asset_enqueue_expands_views(self):
        studio_store.set_stage(self.pid, "board",
                               {"content": GOOD_BOARD, "status": "done",
                                "items": studio_run.parse_board(GOOD_BOARD)})
        with patch.object(studio_queue, "_ensure_worker", lambda: None), \
             patch.object(studio_queue, "_submit_gen",
                          lambda payload: {"id": "t1"}):
            out = studio_queue.enqueue(self.pid, "asset", concurrency=8)
        views = [j["view"] for j in out["queue"]["jobs"]]
        self.assertEqual(views.count("face"), 2)   # 两角色各一张面部
        self.assertEqual(len(views), 4 + 4 + 2)    # 四视图×2 + 场景×2

    def test_refs_prefer_face_and_front(self):
        self.complete_all_views()
        project = studio_store.get_project(self.pid)
        item = studio_run.parse_board(GOOD_BOARD)[1]
        payload, meta = studio_queue._shot_payload_meta(project, item)
        self.assertEqual(set(payload["refs"]["images"][:2]),
                         {"/o/a1-face.png", "/o/a2-face.png"})  # 面部优先
        self.assertIn("/o/a1-front.png", payload["refs"]["images"])


class RetryTests(GatesBase):
    def test_submit_retries_connection_refused(self):
        calls = {"n": 0}

        class FakeGen:
            @staticmethod
            def submit(payload):
                calls["n"] += 1
                if calls["n"] < 3:
                    raise ConnectionError("Connection refused")
                return {"id": "ok"}
        with patch.dict(sys.modules, {"app.gen_api": FakeGen}), \
             patch.object(studio_queue, "_submit_sleep", lambda s: None):
            # _submit_gen 内部 from . import gen_api，走包属性
            import app
            with patch.object(app, "gen_api", FakeGen, create=True):
                out = studio_queue._submit_gen({"prompt": "x"})
        self.assertEqual(out, {"id": "ok"})
        self.assertEqual(calls["n"], 3)

    def test_submit_no_retry_on_business_error(self):
        class FakeGen:
            @staticmethod
            def submit(payload):
                raise ValueError("没有可用渠道")
        import app
        with patch.object(app, "gen_api", FakeGen, create=True):
            with self.assertRaises(ValueError):
                studio_queue._submit_gen({"prompt": "x"})


class QueueAutoRetryTests(GatesBase):
    def test_connection_failure_requeues(self):
        studio_store.set_stage(self.pid, "board",
                               {"content": GOOD_BOARD, "status": "done",
                                "items": studio_run.parse_board(GOOD_BOARD)})
        states = {}
        with patch.object(studio_queue, "_ensure_worker", lambda: None), \
             patch.object(studio_queue, "_submit_gen",
                          lambda payload: {"id": "t1"}), \
             patch.object(studio_queue, "_task_state",
                          lambda tid: states.get(tid)):
            out = studio_queue.enqueue(self.pid, "asset", ["a1"],
                                       concurrency=1)
            self.assertEqual(out["counts"]["running"], 1)
            states["t1"] = {"status": "failed",
                            "error": "提交 ComfyUI 任务失败：Connection refused"}
            out = studio_queue.queue_status(self.pid)
            job = out["queue"]["jobs"][0]
            self.assertEqual(job["status"], "running")  # 重排队并再次放行
            self.assertEqual(job["attempts"], 1)


class QueueConcurrencyTests(GatesBase):
    def test_advance_preserves_concurrent_edits_and_new_jobs(self):
        """提交耗时期间用户改了标题/分镜或新排了任务，_advance 不得用旧快照覆盖。"""
        studio_store.set_stage(self.pid, "board",
                               {"content": GOOD_BOARD, "status": "done",
                                "items": studio_run.parse_board(GOOD_BOARD)})

        def slow_submit(payload):
            # 模拟提交期间用户改了项目标题和资产备注，并额外追加了一条队列任务
            def edit(p):
                p["title"] = "用户并发改名"
                p["stages"]["asset"]["items"][0]["prompt"] = "用户新写的提示词"
                p["queue"]["jobs"].append({
                    "id": "extra-job", "kind": "asset", "item_id": "a2",
                    "view": "wide", "status": "waiting", "task_id": "",
                    "error": "", "created_at": 1, "updated_at": 0})
            studio_store.mutate(self.pid, edit)
            return {"id": "t-concurrent"}

        with patch.object(studio_queue, "_ensure_worker", lambda: None), \
             patch.object(studio_queue, "_submit_gen", slow_submit):
            studio_queue.enqueue(self.pid, "asset", ["a1"], concurrency=1)
        latest = studio_store.get_project(self.pid)
        self.assertEqual(latest["title"], "用户并发改名")
        self.assertEqual(latest["stages"]["asset"]["items"][0]["prompt"],
                         "用户新写的提示词")
        job_ids = [j["id"] for j in latest["queue"]["jobs"]]
        self.assertIn("extra-job", job_ids)

    def test_concurrent_advance_submits_waiting_job_only_once(self):
        """多线程同时推进同一项目，同一条 waiting 任务只能被提交一次。"""
        import threading
        calls = {"n": 0}
        barrier = threading.Barrier(2)

        def slow_submit(payload):
            calls["n"] += 1
            return {"id": f"t-{calls['n']}"}

        # 先手工塞入一条 waiting 任务（跳过 enqueue 自动 _advance）
        def seed(p):
            p["queue"] = {"concurrency": 1, "notified": False, "jobs": [{
                "id": "j-once", "kind": "asset", "item_id": "a2",
                "view": "wide", "status": "waiting", "task_id": "",
                "error": "", "created_at": 1, "updated_at": 0}]}
        studio_store.mutate(self.pid, seed)

        def runner():
            barrier.wait()
            studio_queue._advance(self.pid)

        with patch.object(studio_queue, "_submit_gen", slow_submit):
            t1 = threading.Thread(target=runner)
            t2 = threading.Thread(target=runner)
            t1.start()
            t2.start()
            t1.join()
            t2.join()
        self.assertEqual(calls["n"], 1)


if __name__ == "__main__":
    unittest.main()
