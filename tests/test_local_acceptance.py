"""验收门禁自身的反例：不能把漏项、SKIP、零测试或缺证据误判为放行。"""
from __future__ import annotations

import copy
import json
import sys
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from scripts import acceptance_manifest as manifest  # noqa: E402
from scripts import acceptance_worker as worker  # noqa: E402
from scripts import local_acceptance as runner  # noqa: E402
from scripts.acceptance_dependency import unavailable_executor  # noqa: E402


class ManifestTests(unittest.TestCase):
    def setUp(self):
        self.data = manifest.load_manifest()

    def test_manifest_entries_exist_and_match_release_plan(self):
        self.assertEqual(manifest.validate(self.data), [])

    def test_missing_documented_scenario_is_a_failure(self):
        self.data["cases"].pop()
        self.assertTrue(any("覆盖" in e for e in manifest.validate(self.data)))

    def test_duplicate_case_is_rejected(self):
        self.data["cases"].append(self.data["cases"][0])
        self.assertTrue(any("重复" in e for e in manifest.validate(self.data)))

    def test_pre_filled_pass_is_rejected(self):
        self.data["cases"][0]["result"] = {"verdict": "PASS"}
        self.assertTrue(any("预填" in e for e in manifest.validate(self.data)))

    def test_unknown_job_is_rejected(self):
        self.data["cases"][0]["supporting_jobs"] = ["nonexistent-test"]
        self.assertTrue(any("不存在" in e for e in manifest.validate(self.data)))

    def test_job_path_cannot_escape_workspace(self):
        job = {"id": "bad", "path": "../outside.py"}
        self.assertTrue(manifest.check_job(job, ROOT))

    def test_generated_records_are_all_pending(self):
        rows = manifest.pending_records(self.data)["cases"]
        self.assertEqual(set(rows), {row["id"] for row in self.data["cases"]})
        self.assertTrue(all(row["verdict"] == "TODO" for row in rows.values()))


class VerdictTests(unittest.TestCase):
    def setUp(self):
        self.data = {"version": "0.3.0", "cases": [{"id": "LOCAL-BOOT-01"}]}
        self.records = manifest.pending_records(self.data)
        self.home = Path(tempfile.mkdtemp(prefix="acceptance-verdict-test-"))

    def test_pending_and_skip_do_not_pass(self):
        for verdict in ("TODO", "SKIP", "BLOCKED", "N/A"):
            self.records["cases"]["LOCAL-BOOT-01"]["verdict"] = verdict
            self.assertEqual(manifest.release_verdict(self.records)["decision"], "INCOMPLETE")

    def test_empty_results_do_not_pass(self):
        self.assertEqual(manifest.release_verdict({"cases": {}})["decision"], "INCOMPLETE")

    def test_fail_is_preserved(self):
        self.records["cases"]["LOCAL-BOOT-01"]["verdict"] = "FAIL"
        self.assertEqual(manifest.release_verdict(self.records)["decision"], "FAIL")

    def test_pass_requires_observation_and_evidence(self):
        self.records["cases"]["LOCAL-BOOT-01"]["verdict"] = "PASS"
        self.assertEqual(manifest.release_verdict(self.records)["decision"], "INCOMPLETE")

    def test_missing_or_outside_evidence_does_not_pass(self):
        row = self.records["cases"]["LOCAL-BOOT-01"]
        row.update({"verdict": "PASS", "observed": "实测值", "evidence": ["../outside.txt"]})
        self.assertEqual(manifest.review_records(self.data, self.records, self.home)["decision"],
                         "INCOMPLETE")

    def test_wrong_version_or_missing_case_does_not_pass(self):
        self.records["version"] = "0.2.0"
        self.assertTrue(manifest.review_records(self.data, self.records, self.home)["blocked"])

    def test_actual_evidence_and_matching_ids_can_pass(self):
        (self.home / "observed.txt").write_text("实测值与输入输出记录", encoding="utf-8")
        self.records["cases"]["LOCAL-BOOT-01"] = {
            "verdict": "PASS", "observed": "可编辑", "evidence": ["observed.txt"]}
        self.assertEqual(manifest.review_records(self.data, self.records, self.home)["decision"], "PASS")


class IsolationTests(unittest.TestCase):
    def test_offline_dependency_rejects_both_reads_and_generation(self):
        with unavailable_executor() as base:
            for path, body in (("/object_info", None), ("/prompt", b"{}")):
                request = urllib.request.Request(base + path, data=body)
                with self.assertRaises(urllib.error.HTTPError) as caught:
                    urllib.request.urlopen(request, timeout=2)
                self.assertEqual(caught.exception.code, 503)

    def test_user_paths_and_credentials_are_not_inherited(self):
        home = Path(tempfile.mkdtemp(prefix="acceptance-env-test-"))
        inherited = {"SIMPLE_HOME": "private-user-home", "SIMPLE_API_KEYS": "private-key",
                     "SIMPLE_DATA_DIR": "private-data", "OPENAI_API_KEY": "private-key",
                     "COMFY_LIVE_GEN": "1", "PATH": "system-path"}
        env = runner.isolated_env(home, inherited)
        self.assertEqual(env["SIMPLE_DATA_DIR"], str(home / "data"))
        self.assertNotIn("private-key", env.values())
        self.assertNotIn("COMFY_LIVE_GEN", env)
        self.assertNotIn("OPENAI_API_KEY", env)
        self.assertEqual(env["PATH"], "system-path")

    def test_init_refuses_to_write_runtime_files_in_workspace(self):
        with self.assertRaises(ValueError):
            runner.initialize(ROOT / "data" / "acceptance", manifest.load_manifest())

    def test_init_does_not_overwrite_existing_manual_results(self):
        home = Path(tempfile.mkdtemp(prefix="acceptance-init-test-"))
        data = manifest.load_manifest()
        runner.initialize(home, data)
        with self.assertRaises(ValueError):
            runner.initialize(home, data)


class WorkerTests(unittest.TestCase):
    def test_zero_tests_are_not_pass(self):
        home = Path(tempfile.mkdtemp(prefix="acceptance-worker-test-"))
        path = home / "empty.py"
        path.write_text("value = 1\n", encoding="utf-8")
        self.assertEqual(worker.run_file(path)["verdict"], "FAIL")

    def test_skipped_tests_are_incomplete(self):
        home = Path(tempfile.mkdtemp(prefix="acceptance-worker-test-"))
        path = home / "skipped.py"
        path.write_text("import unittest\nclass T(unittest.TestCase):\n"
                        " @unittest.skip('missing prerequisite')\n"
                        " def test_skip(self): pass\n", encoding="utf-8")
        result = worker.run_file(path)
        self.assertEqual(result["verdict"], "INCOMPLETE")
        self.assertEqual(result["skipped"], 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
