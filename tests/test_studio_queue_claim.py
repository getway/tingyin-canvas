# -*- coding: utf-8 -*-
"""导演台队列防重复提交：per-project 锁 + claim 落盘 + 接口不阻塞。

背景（2026-12-22 尾帧实测）：_advance 无锁，worker 与队列接口并发推进时
同一 job 被重复提交两次白烧 GPU，慢提交还把队列接口阻塞 >120s。
"""
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from app import studio_queue, studio_store  # noqa: E402
from test_studio_phase2 import Phase2Base  # noqa: E402


class QueueClaimTests(Phase2Base):
    def _wait_status(self, pred, timeout=5.0):
        deadline = time.time() + timeout
        out = studio_queue.queue_status(self.pid)
        while not pred(out) and time.time() < deadline:
            time.sleep(0.05)
            out = studio_queue.queue_status(self.pid)
        return out

    def test_concurrent_advance_submits_once_claim_persisted(self):
        started, release = threading.Event(), threading.Event()
        seen = {}

        def slow_submit(payload):
            job = studio_store.get_project(self.pid)["queue"]["jobs"][0]
            seen["status"] = job["status"]
            seen["claim_id"] = job.get("claim_id")
            started.set()
            release.wait(10)
            self.task_states["task-slow"] = {"status": "running",
                                             "result": {}}
            return {"id": "task-slow"}

        with patch.object(studio_queue, "_submit_gen", slow_submit):
            out = studio_queue.enqueue(self.pid, "asset", ["a1"],
                                       concurrency=1)
            self.assertTrue(started.wait(5))
            # 提交进行中：claim 已落盘，接口快速返回 claiming 计数
            self.assertEqual(seen["status"], "claiming")
            self.assertTrue(seen["claim_id"])
            self.assertEqual(out["counts"]["claiming"], 1)
            threads = [threading.Thread(target=studio_queue._advance,
                                         args=(self.pid,))
                       for _ in range(3)]
            for t in threads:
                t.start()
            t0 = time.time()
            out = studio_queue.queue_status(self.pid)
            self.assertLess(time.time() - t0, 0.4)  # 不被慢提交阻塞
            self.assertEqual(out["counts"]["claiming"], 1)
            release.set()
            for t in threads:
                t.join(10)
            out = self._wait_status(lambda o: o["counts"]["running"] == 1)
        self.assertEqual(out["counts"]["running"], 1)
        # 四视图只放行第一条且只提交一次（并发推进没有重复提交）
        self.assertEqual(len(self.submitted), 0)  # 假渠道未被调用
        jobs = out["project"]["queue"]["jobs"]
        self.assertEqual([j["task_id"] for j in jobs if j["task_id"]],
                         ["task-slow"])
        self.assertEqual(jobs[0]["claim_id"], "")  # running 后 claim 已释放

    def test_queue_status_fast_during_slow_submit(self):
        def slow_submit(payload):
            time.sleep(2)
            self.task_states["task-slow"] = {"status": "running",
                                             "result": {}}
            return {"id": "task-slow"}

        with patch.object(studio_queue, "_submit_gen", slow_submit):
            t0 = time.time()
            out = studio_queue.enqueue(self.pid, "asset", ["a1"],
                                       concurrency=1)
            elapsed = time.time() - t0
            # 入队接口短等后返回，不等 2s 慢提交完成
            self.assertLess(elapsed, 1.2)
            self.assertEqual(out["counts"]["claiming"], 1)
            self.assertEqual(out["counts"]["waiting"], 3)
            out = self._wait_status(lambda o: o["counts"]["running"] == 1)
            self.assertEqual(out["counts"]["running"], 1)

    def test_claiming_recovery_no_resubmit_then_retry(self):
        # 模拟崩溃重启：job 停在 claiming，推进恢复时不自动重提
        def add_job(p):
            p["queue"] = {"concurrency": 1, "notified": False, "jobs": [
                {"id": "job-crash", "kind": "asset", "item_id": "a1",
                 "view": "front", "status": "claiming", "task_id": "",
                 "error": "", "claim_id": "deadbeef", "claimed_at": 1,
                 "created_at": 0, "updated_at": 0}]}
        studio_store.mutate(self.pid, add_job)
        studio_queue._advance(self.pid)
        job = studio_store.get_project(self.pid)["queue"]["jobs"][0]
        self.assertEqual(job["status"], "failed")
        self.assertEqual(job["claim_id"], "")
        self.assertIn("核对", job["error"])  # 指路先核对再重试，防重复生成
        self.assertEqual(len(self.submitted), 0)  # 没有自动重提
        # 用户核对后点重试：正常重新入队提交
        out = studio_queue.retry_job(self.pid, "job-crash")
        out = self._wait_status(lambda o: o["counts"]["running"] == 1)
        self.assertEqual(out["counts"]["running"], 1)
        self.assertEqual(len(self.submitted), 1)

    def test_submit_failure_releases_claim_and_retryable(self):
        with patch.object(studio_queue, "_submit_gen",
                          side_effect=RuntimeError("渠道离线")):
            out = studio_queue.enqueue(self.pid, "asset", ["a1"],
                                       concurrency=1)
            out = self._wait_status(lambda o: o["counts"]["failed"] == 4)
        self.assertEqual(out["counts"]["failed"], 4)
        for job in out["project"]["queue"]["jobs"]:
            self.assertEqual(job["claim_id"], "")  # 失败释放 claim
            self.assertIn("渠道离线", job["error"])
        job_id = out["project"]["queue"]["jobs"][0]["id"]
        studio_queue.retry_job(self.pid, job_id)
        out = self._wait_status(lambda o: o["counts"]["running"] == 1)
        self.assertEqual(out["counts"]["running"], 1)


if __name__ == "__main__":
    unittest.main()
