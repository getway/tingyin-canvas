# -*- coding: utf-8 -*-
"""导演台尾帧无缝衔接：抽尾帧挂载 / 段间依赖 / 重跑 stale / 入队顺序。

提交与查状态、抽帧用假实现注入，不碰真渠道与 ffmpeg。
"""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app import config, studio_queue, studio_seam, studio_store
from app.studio_store import StudioError


def _shot(no, **kw):
    row = {"id": f"b{no}", "no": no, "shot": "中景", "camera": "固定",
           "blocking": "人物画面中央", "action": f"第{no}段动作",
           "action_start": "站立", "action_end": "转身", "seam": "尾帧衔接",
           "dialogue": "", "duration_s": 5, "asset_names": ["信封"],
           "prompt": f"主体与动作：第{no}段", "task_id": "",
           "output_url": "", "node_id": ""}
    row.update(kw)
    return row


class TailframeBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        for name, sub in (("DATA_DIR", "data"), ("OUTPUT_DIR", "output"),
                          ("INPUT_DIR", "input")):
            patcher = patch.object(config, name, root / sub)
            patcher.start()
            self.addCleanup(patcher.stop)
        (root / "output").mkdir(parents=True)
        self.project = studio_store.create_project("衔接剧", "idea", "想法")
        self.pid = self.project["id"]
        studio_store.set_locks(self.pid, {
            "genre": "都市", "aspect": "9:16", "style": "电影感",
            "model": "h3", "seam": "tail-frame", "duration_s": 60},
            confirm=True)
        studio_store.set_stage(self.pid, "asset", {
            "content": "x", "status": "done", "items": [
                {"id": "a1", "kind": "道具", "name": "信封", "anchor": "牛皮纸",
                 "prompt": "信封特写", "node_id": "",
                 "image_url": "/assets/output/env.png",
                 "views": {"single": {"url": "/assets/output/env.png",
                                      "status": "done"}}}]})
        studio_store.set_stage(self.pid, "board", {
            "content": "x", "status": "done",
            "items": [_shot(1), _shot(2), _shot(3)]})
        self.submitted = []
        self.task_states = {}
        self.counter = 0

        def fake_submit(payload):
            self.counter += 1
            task_id = f"task{self.counter}"
            self.submitted.append((task_id, payload))
            self.task_states[task_id] = {"status": "running", "result": {}}
            return {"id": task_id}

        def fake_extract(source):
            fd, name = tempfile.mkstemp(suffix=".png")
            Path(name).write_bytes(b"\x89PNG fake tail frame")
            return Path(name)

        for target, fn in (("_submit_gen", fake_submit),
                           ("_task_state",
                            lambda tid: self.task_states.get(tid)),
                           ("_ensure_worker", lambda: None),
                           ("_notify_done", lambda *a: None)):
            patcher = patch.object(studio_queue, target, fn)
            patcher.start()
            self.addCleanup(patcher.stop)
        patcher = patch.object(studio_seam, "_extract_png", fake_extract)
        patcher.start()
        self.addCleanup(patcher.stop)

    def succeed(self, task_id, name):
        (config.OUTPUT_DIR / name).write_bytes(b"fake video " + name.encode())
        self.task_states[task_id] = {
            "status": "succeeded",
            "result": {"items": [{"url": f"/assets/output/{name}"}]}}

    def board(self):
        return studio_store.get_project(self.pid)["stages"]["board"]["items"]


class AssetOrderTests(TailframeBase):
    def test_asset_enqueue_without_board_or_script(self):
        other = studio_store.create_project("资产先行", "idea", "想法")
        studio_store.set_locks(other["id"], {
            "genre": "都市", "aspect": "9:16", "style": "电影感",
            "model": "h3", "seam": "tail-frame", "duration_s": 60},
            confirm=True)
        studio_store.set_stage(other["id"], "asset", {
            "content": "x", "status": "done", "items": [
                {"id": "a1", "kind": "道具", "name": "信封", "anchor": "",
                 "prompt": "特写", "image_url": "", "node_id": ""}]})
        out = studio_queue.enqueue(other["id"], "asset")  # 无剧本/分镜也放行
        self.assertEqual(out["counts"]["running"], 1)
        # 分镜入队仍要求分镜阶段有产物
        with self.assertRaises(StudioError) as ctx:
            studio_queue.enqueue(other["id"], "shot")
        self.assertIn("分镜", str(ctx.exception))

    def test_asset_enqueue_still_needs_confirmed_locks(self):
        other = studio_store.create_project("未锁", "idea", "想法")
        studio_store.set_stage(other["id"], "asset", {
            "content": "x", "status": "done", "items": [
                {"id": "a1", "kind": "道具", "name": "信封", "anchor": "",
                 "prompt": "特写", "image_url": "", "node_id": ""}]})
        with self.assertRaises(StudioError) as ctx:
            studio_queue.enqueue(other["id"], "asset")
        self.assertIn("立项锁", str(ctx.exception))


class SeamMountTests(TailframeBase):
    def _prev_done(self):
        (config.OUTPUT_DIR / "s1.mp4").write_bytes(b"video1")
        items = self.board()
        items[0]["output_url"] = "/assets/output/s1.mp4"
        studio_store.set_stage(self.pid, "board", {
            "content": "x", "status": "done", "items": items})
        return studio_store.get_project(self.pid)

    def test_anchor_payload_and_tail_frame_record(self):
        project = self._prev_done()
        item = project["stages"]["board"]["items"][1]
        payload, meta = studio_queue._shot_payload_meta(project, item)
        self.assertEqual(payload["model_id"], "builtin/h3-anchor")
        self.assertEqual(payload["refs"]["context"], "/assets/output/s1.mp4")
        self.assertIn("段缝衔接", payload["prompt"])
        self.assertEqual(meta["seam"]["mode"], "anchor")
        tail = project["stages"]["board"]["items"][0]["tail_frame"]
        self.assertEqual(tail["source_no"], 1)
        self.assertEqual(tail["source_output_url"], "/assets/output/s1.mp4")
        self.assertTrue(tail["extracted_at"])
        saved = (config.OUTPUT_DIR / "studio" / self.pid
                 / Path(tail["url"]).name)
        self.assertTrue(saved.is_file())  # 尾帧落项目目录

    def test_tail_ref_fallback_first_slot_and_picture_shift(self):
        project = self._prev_done()
        item = project["stages"]["board"]["items"][1]
        item["asset_names"] = ["信封"]
        assets = project["stages"]["asset"]["items"]
        assets[0]["image_url"] = "/assets/output/env.png"
        assets[0]["views"] = {"single": {"url": "/assets/output/env.png",
                                         "status": "done"}}
        payload, meta = studio_queue._shot_payload_meta(
            project, item, force_ref=True)
        self.assertEqual(meta["seam"]["mode"], "tail-ref")
        self.assertIn("tail-", payload["refs"]["images"][0])
        self.assertEqual(payload["refs"]["images"][1],
                         "/assets/output/env.png")
        self.assertIn("<Picture 1> 是上一段的尾帧", payload["prompt"])
        self.assertIn("信封（单体特写）=<Picture 2>", payload["prompt"])

    def test_first_shot_and_hard_cut_have_no_seam(self):
        project = studio_store.get_project(self.pid)
        payload, meta = studio_queue._shot_payload_meta(
            project, project["stages"]["board"]["items"][0])
        self.assertNotIn("seam", meta)
        self.assertEqual(payload["model_id"], "builtin/h3-full-single")
        project["locks"]["seam"] = "hard-cut"
        payload, meta = studio_queue._shot_payload_meta(
            project, project["stages"]["board"]["items"][1])
        self.assertNotIn("seam", meta)


class DependencyTests(TailframeBase):
    def test_shots_run_in_segment_order_and_wait_for_tail(self):
        out = studio_queue.enqueue(self.pid, "shot", ["b2", "b1"],
                                   concurrency=8)
        # 段序入队 + 镜2 等镜1：并发再高也只提交镜1
        self.assertEqual([j["item_id"] for j in out["queue"]["jobs"]],
                         ["b1", "b2"])
        self.assertEqual(len(self.submitted), 1)
        self.assertEqual(out["counts"]["waiting"], 1)
        self.assertIn("待镜1", out["queue"]["jobs"][1]["wait_reason"])
        self.succeed("task1", "s1.mp4")
        out = studio_queue.queue_status(self.pid)
        self.assertEqual(len(self.submitted), 2)
        payload = self.submitted[1][1]
        self.assertEqual(payload["model_id"], "builtin/h3-anchor")
        self.assertEqual(payload["refs"]["context"], "/assets/output/s1.mp4")
        item1 = self.board()[0]
        self.assertTrue(item1["tail_frame"]["url"])
        annotated = out["project"]["stages"]["board"]["items"]
        self.assertEqual(annotated[1]["seam_state"]["state"], "mounted"
                         if annotated[1].get("output_url") else "ready")
        self.succeed("task2", "s2.mp4")
        studio_queue.queue_status(self.pid)
        item2 = self.board()[1]
        self.assertEqual(item2["seam_used"]["mode"], "anchor")
        project = studio_store.get_project(self.pid)
        self.assertEqual(studio_seam.seam_state(project, item2)["state"],
                         "mounted")

    def test_failed_prev_blocks_downstream_not_unrelated(self):
        studio_queue.enqueue(self.pid, "shot", ["b1", "b2"], concurrency=8)
        self.task_states["task1"] = {"status": "failed",
                                     "error": "渠道离线"}
        out = studio_queue.queue_status(self.pid)
        jobs = {j["item_id"]: j for j in out["queue"]["jobs"]}
        self.assertEqual(jobs["b2"]["status"], "failed")
        self.assertIn("上段镜1生成失败", jobs["b2"]["error"])
        self.assertIn("先重跑上段", jobs["b2"]["error"])
        # 无关的资产生图不被失败段阻塞
        out = studio_queue.enqueue(self.pid, "asset", ["a1"])
        self.assertEqual(out["counts"]["running"], 1)

    def test_single_downstream_without_prev_output_blocked_clearly(self):
        out = studio_queue.enqueue(self.pid, "shot", ["b2"])
        job = out["queue"]["jobs"][0]
        self.assertEqual(job["status"], "failed")
        self.assertIn("上段镜1还没生成", job["error"])

    def test_anchor_submit_failure_falls_back_to_tail_ref(self):
        studio_queue.enqueue(self.pid, "shot", ["b1"])
        self.succeed("task1", "s1.mp4")
        studio_queue.queue_status(self.pid)
        real = studio_queue._submit_gen
        calls = []

        def flaky(payload):
            calls.append(payload)
            if payload.get("model_id") == "builtin/h3-anchor":
                raise RuntimeError("模板节点不存在 H3AnchorTrim")
            return real(payload)

        with patch.object(studio_queue, "_submit_gen", flaky):
            out = studio_queue.enqueue(self.pid, "shot", ["b2"])
        job = [j for j in out["queue"]["jobs"]
               if j["item_id"] == "b2"][0]
        self.assertEqual(job["status"], "running")
        self.assertEqual(job["seam"]["mode"], "tail-ref")
        self.assertIn("tail-", calls[1]["refs"]["images"][0])


class RerunStaleTests(TailframeBase):
    def test_rerun_updates_tail_and_marks_downstream_stale(self):
        studio_queue.enqueue(self.pid, "shot", ["b1", "b2", "b3"],
                             concurrency=8)
        self.succeed("task1", "s1.mp4")
        studio_queue.queue_status(self.pid)
        self.succeed("task2", "s2.mp4")
        studio_queue.queue_status(self.pid)
        self.succeed("task3", "s3.mp4")
        studio_queue.queue_status(self.pid)
        self.assertEqual(studio_queue.compose_list(self.pid)
                         ["seam_warnings"], [])
        # 重跑镜1 → 新产物 → 镜2/镜3 标 stale，合成检查提示
        studio_queue.enqueue(self.pid, "shot", ["b1"])
        self.succeed("task4", "s1b.mp4")
        studio_queue.queue_status(self.pid)
        items = self.board()
        self.assertEqual(items[0]["tail_frame"]["source_output_url"],
                         "/assets/output/s1b.mp4")
        self.assertTrue(items[1]["seam_stale"])
        self.assertTrue(items[2]["seam_stale"])
        project = studio_store.get_project(self.pid)
        self.assertEqual(studio_seam.seam_state(project, items[1])["state"],
                         "stale")
        warnings = studio_queue.compose_list(self.pid)["seam_warnings"]
        self.assertTrue(any("镜2" in w and "过期" in w for w in warnings))
        # 重跑镜2 后 stale 清除并按新尾帧衔接
        studio_queue.enqueue(self.pid, "shot", ["b2"])
        self.assertEqual(self.submitted[-1][1]["refs"]["context"],
                         "/assets/output/s1b.mp4")
        self.succeed("task5", "s2b.mp4")
        studio_queue.queue_status(self.pid)
        self.assertFalse(self.board()[1]["seam_stale"])


if __name__ == "__main__":
    unittest.main()
