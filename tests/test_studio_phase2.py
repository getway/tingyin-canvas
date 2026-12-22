# -*- coding: utf-8 -*-
"""AI 创作台二期：生成队列状态机 / 资产回填 / genre skill / 合成清单 / 题材助手。

提交与查状态用假实现注入，不碰真渠道；存储 patch 到临时目录。
"""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app import config, studio_queue, studio_run, studio_skills, studio_store
from app.studio_store import StudioError


class Phase2Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = patch.object(config, "DATA_DIR", Path(self.tmp.name))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.project = studio_store.create_project(
            "测试剧", "idea", "一个外卖员发现订单来自未来")
        self.pid = self.project["id"]
        studio_store.set_locks(self.pid, {
            "genre": "都市奇幻", "aspect": "9:16", "style": "韩系电影感",
            "model": "h3", "seam": "tail-frame", "duration_s": 60,
            "genre_pack": "combat"}, confirm=True)
        studio_store.set_stage(self.pid, "asset", {
            "content": "x", "status": "done", "items": [
                {"id": "a1", "kind": "角色", "name": "林晚", "anchor": "红围巾",
                 "prompt": "定妆图", "image_url": "", "node_id": ""},
                {"id": "a2", "kind": "场景", "name": "便利店", "anchor": "暖黄灯",
                 "prompt": "全景空镜", "image_url": "", "node_id": ""}]})
        studio_store.set_stage(self.pid, "board", {
            "content": "x", "status": "done", "items": [
                {"id": "b1", "no": 1, "shot": "特写", "camera": "推镜",
                 "blocking": "林晚画面中央面朝镜头", "action": "红围巾林晚抬头",
                 "action_start": "低头", "action_end": "抬头看镜头",
                 "seam": "开场", "dialogue": "你来了", "duration_s": 6,
                 "asset_names": ["林晚"], "prompt": "", "task_id": "",
                 "output_url": "", "node_id": ""},
                {"id": "b2", "no": 2, "shot": "全景", "camera": "固定",
                 "blocking": "街道全景无人", "action": "雨夜街道",
                 "action_start": "雨落", "action_end": "雨停",
                 "seam": "硬切全景", "dialogue": "", "duration_s": 4,
                 "asset_names": [], "prompt": "", "task_id": "",
                 "output_url": "/assets/output/b2.mp4", "node_id": ""}]})
        # 假渠道：提交即 running，状态由 self.task_states 控制
        self.submitted = []
        self.task_states = {}
        self.counter = 0

        def fake_submit(payload):
            self.counter += 1
            task_id = f"task{self.counter}"
            self.submitted.append((task_id, payload))
            self.task_states[task_id] = {"status": "running", "result": {}}
            return {"id": task_id}

        for target, fn in (("_submit_gen", fake_submit),
                           ("_task_state", lambda tid: self.task_states.get(tid)),
                           ("_ensure_worker", lambda: None),
                           ("_notify_done", lambda *a: None)):
            patcher = patch.object(studio_queue, target, fn)
            patcher.start()
            self.addCleanup(patcher.stop)

    def _complete_views(self, asset_id):
        project = studio_store.get_project(self.pid)
        for item in project["stages"]["asset"]["items"]:
            if item["id"] == asset_id:
                item["views"] = {v: {"url": f"/assets/output/{asset_id}-{v}.png",
                                     "status": "done"}
                                 for v in ("front", "side", "back", "face")}
                item["image_url"] = item["views"]["front"]["url"]
        studio_store.set_stage(self.pid, "asset", {
            "content": "x", "status": "done",
            "items": project["stages"]["asset"]["items"]})

    def succeed(self, task_id, url):
        self.task_states[task_id] = {
            "status": "succeeded",
            "result": {"items": [{"url": url, "kind": "image"}]}}


class QueueTests(Phase2Base):
    def test_asset_enqueue_concurrency1_and_backfill(self):
        out = studio_queue.enqueue(self.pid, "asset", concurrency=1)
        # 角色四视图+场景两视图=6 条；并发 1 只放行第一条
        self.assertEqual(out["counts"], {"waiting": 5, "claiming": 0,
                                         "running": 1, "done": 0,
                                         "failed": 0})
        payload = self.submitted[0][1]
        self.assertEqual(payload["model_id"], "builtin/qwen21-turbo-t2i")
        self.assertIn("韩系电影感", payload["prompt"])  # 风格锁进提示词
        self.assertIn("战斗类型规则", payload["prompt"])  # genre 包生效
        self.succeed("task1", "/assets/output/a1.png")
        out = studio_queue.queue_status(self.pid)
        self.assertEqual(out["counts"]["done"], 1)
        self.assertEqual(out["counts"]["running"], 1)  # 第二条自动放行
        items = out["project"]["stages"]["asset"]["items"]
        self.assertEqual(items[0]["image_url"], "/assets/output/a1.png")
        self.assertEqual(items[0]["views"]["front"]["url"],
                         "/assets/output/a1.png")

    def test_batch_shots_skip_done_and_retry_failed(self):
        self._complete_views("a1")
        out = studio_queue.enqueue(self.pid, "shot")  # b2 已有产物，只排 b1
        self.assertEqual(len(out["queue"]["jobs"]), 1)
        self.task_states["task1"] = {"status": "failed", "error": "渠道离线"}
        out = studio_queue.queue_status(self.pid)
        self.assertEqual(out["counts"]["failed"], 1)
        job_id = out["queue"]["jobs"][0]["id"]
        out = studio_queue.retry_job(self.pid, job_id)
        self.assertEqual(out["counts"]["running"], 1)
        self.succeed("task2", "/assets/output/b1.mp4")
        out = studio_queue.queue_status(self.pid)
        item = out["project"]["stages"]["board"]["items"][0]
        self.assertEqual(item["output_url"], "/assets/output/b1.mp4")

    def test_submit_failure_recorded_not_fake_queued(self):
        with patch.object(studio_queue, "_submit_gen",
                          side_effect=RuntimeError("没有可用渠道")):
            out = studio_queue.enqueue(self.pid, "asset", ["a1"])
        self.assertEqual(out["counts"]["failed"], 4)  # 四视图逐条记失败
        self.assertIn("没有可用渠道", out["queue"]["jobs"][0]["error"])

    def test_lock_gate_still_blocks_queue(self):
        other = studio_store.create_project("未锁", "idea", "想法")
        with self.assertRaises(StudioError) as ctx:
            studio_queue.enqueue(other["id"], "asset")
        self.assertIn("立项锁", str(ctx.exception))

    def test_duplicate_enqueue_not_repeated(self):
        studio_queue.enqueue(self.pid, "asset", ["a1"])
        out = studio_queue.enqueue(self.pid, "asset", ["a1"])
        self.assertEqual(len(out["queue"]["jobs"]), 4)  # 四视图各一条，不重复排


class GenreSkillTests(Phase2Base):
    def test_genre_skills_registered(self):
        ids = {s["id"] for s in studio_skills.list_skills()}
        self.assertTrue({"topic-advisor", "genre-combat", "genre-xuanhuan",
                         "genre-real"} <= ids)

    def test_genre_rules_into_text_prompt_and_disable(self):
        project = studio_store.get_project(self.pid)
        _, prompt = studio_run.build_prompt(project, "board")
        self.assertIn("战斗类型规则", prompt)
        studio_skills.update_skill("genre-combat", {"enabled": False})
        self.assertEqual(studio_run.genre_rules(project), "")

    def test_topic_advice_writes_draft_not_confirmed(self):
        async def fake_collect(agent, prompt, model):
            return ("题材：都市逆袭\n受众：下沉女性\n卖点：订单来自未来\n"
                    "风险：同质化\n风格：韩系电影感\n画幅：9:16\n理由：钩子强")
        with patch.object(studio_queue, "_pick_agent",
                          lambda: ({"id": "x"}, "m")), \
             patch.object(studio_queue, "_collect", fake_collect):
            out = studio_queue.topic_advice(self.pid, benchmark="某爆款短剧")
        self.assertEqual(out["advice"]["题材"], "都市逆袭")
        locks = out["project"]["locks"]
        # 锁已确认（都市奇幻）：助手建议冲突以锁为准，不静默改写
        self.assertEqual(locks["genre"], "都市奇幻")
        self.assertTrue(locks["confirmed"])
        self.assertTrue(out["conflicts"])


class ComposeTests(Phase2Base):
    def test_compose_list_missing_and_total(self):
        data = studio_queue.compose_list(self.pid)
        self.assertEqual(data["total_duration_s"], 10.0)
        self.assertEqual(data["missing"], 1)
        self.assertFalse(data["ready"])
        self.assertTrue(data["clips"][0]["missing"])

    def test_compose_export_text_and_json(self):
        text = studio_queue.compose_export(self.pid, "text")["content"]
        self.assertIn("缺失", text)
        self.assertIn("镜2", text)
        js = studio_queue.compose_export(self.pid, "json")["content"]
        self.assertIn('"missing": 1', js)

    def test_compose_run_rejects_missing(self):
        with self.assertRaises(StudioError) as ctx:
            studio_queue.compose_run(self.pid)
        self.assertIn("没生成", str(ctx.exception))

    def test_find_by_canvas(self):
        self.assertIsNone(studio_store.find_by_canvas("nope"))
        studio_store.update_project(self.pid, {"canvas_id": "c9"})
        self.assertEqual(studio_store.find_by_canvas("c9")["id"], self.pid)

    def test_canvas_topbar_always_has_studio_entry(self):
        """2026-12-22 全流程 P1：普通画布无导演台/创作台入口。

        顶栏 chip 常显：普通画布「创作台」→/studio，同步画布升级为
        「返回创作台 · 项目」；移动端靠 canvas-touch 收纳进「更多」。
        """
        root = Path(__file__).resolve().parents[1]
        js = (root / "static" / "js" / "canvas-studio-return.js").read_text(
            encoding="utf-8", errors="replace")
        # 合并口径：无项目 paint([]) 通用入口，多项目菜单（journey-studio）
        self.assertIn("paint([])", js)
        self.assertIn("window.location.href = '/studio';", js)
        self.assertIn("'创作台'", js)
        self.assertIn("个项目 ▾", js)
        self.assertIn("'返回创作台 · '", js)
        self.assertNotIn("普通画布：不显示", js)
        touch = (root / "static" / "js" / "canvas-touch.js").read_text(
            encoding="utf-8", errors="replace")
        self.assertIn("'#studioReturnBtn'", touch,
                      "移动顶栏收纳清单要含创作台 chip")


class ShotRefMountTests(Phase2Base):
    """分镜生成真挂载出镜资产参考图（人物一致性）。"""

    def _project_with_images(self):
        studio_store.set_stage(self.pid, "asset", {
            "content": "x", "status": "done", "items": [
                {"id": "a1", "kind": "角色", "name": "林晚", "anchor": "红围巾",
                 "prompt": "定妆图", "image_url": "/assets/output/lin.png",
                 "node_id": ""},
                {"id": "a2", "kind": "场景", "name": "便利店", "anchor": "暖黄灯",
                 "prompt": "全景", "image_url": "/assets/output/shop.png",
                 "node_id": ""},
                {"id": "a3", "kind": "道具", "name": "长剑（林晚腰剑）",
                 "anchor": "青铜剑", "prompt": "特写", "image_url": "",
                 "node_id": ""}]})
        return studio_store.get_project(self.pid)

    def test_shot_payload_mounts_refs_and_picture_decl(self):
        project = self._project_with_images()
        item = {"id": "b1", "no": 1, "shot": "特写", "camera": "推镜",
                "action": "林晚抬头", "dialogue": "", "duration_s": 5,
                "asset_names": ["便利店", "林晚", "长剑"], "prompt": "主体与动作：抬头"}
        payload, meta = studio_queue._shot_payload_meta(project, item)
        # 角色优先排前，场景其次；没图的道具回退并标注
        self.assertEqual(payload["refs"]["images"],
                         ["/assets/output/lin.png", "/assets/output/shop.png"])
        self.assertIn("林晚（正面全身）=<Picture 1>", payload["prompt"])
        self.assertIn("便利店（全景）=<Picture 2>", payload["prompt"])
        self.assertEqual(meta["ref_names"], ["林晚", "便利店"])
        self.assertEqual(meta["ref_missing"], ["长剑"])
        self.assertEqual(payload["params"]["resolution"], "768x1376")

    def test_shot_refs_cap_and_no_image_fallback(self):
        assets = [{"id": f"a{i}", "kind": "角色", "name": f"角{i}",
                   "anchor": "", "prompt": "", "node_id": "",
                   "image_url": f"/assets/output/{i}.png"} for i in range(7)]
        studio_store.set_stage(self.pid, "asset",
                               {"content": "x", "status": "done", "items": assets})
        project = studio_store.get_project(self.pid)
        item = {"asset_names": [f"角{i}" for i in range(7)], "prompt": "x",
                "duration_s": 5}
        payload, meta = studio_queue._shot_payload_meta(project, item)
        self.assertEqual(len(payload["refs"]["images"]), studio_queue.SHOT_REF_CAP)
        self.assertEqual(meta["ref_missing"], ["角5", "角6"])
        # 资产全没图：不带 refs，纯提示词回退
        item2 = {"asset_names": ["不存在"], "prompt": "x", "duration_s": 5}
        payload2, meta2 = studio_queue._shot_payload_meta(project, item2)
        self.assertNotIn("refs", payload2)
        self.assertEqual(meta2["ref_missing"], ["不存在"])

    def test_enqueue_records_ref_meta_on_job(self):
        self._project_with_images()
        self._complete_views("a1")
        out = studio_queue.enqueue(self.pid, "shot", ["b1"])
        job = out["queue"]["jobs"][0]
        self.assertEqual(job["ref_names"], ["林晚", "林晚"])  # 面部+正面
        self.assertEqual(self.submitted[0][1]["refs"]["images"],
                         ["/assets/output/a1-face.png",
                          "/assets/output/a1-front.png"])



if __name__ == "__main__":
    unittest.main()
