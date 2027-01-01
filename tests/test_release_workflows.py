"""0.3.0 随包工作流覆盖、12套补充模板落点与真跑探针回归（离线）。"""
from __future__ import annotations

import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
_HOME = Path(tempfile.mkdtemp(prefix="release-workflow-test-"))
os.environ.update({"SIMPLE_HOME": str(_HOME), "SIMPLE_DATA_DIR": str(_HOME / "data"),
                   "SIMPLE_ASSET_DIR": str(_HOME / "assets"),
                   "SIMPLE_LOG_DIR": str(_HOME / "logs")})

from scripts import live_all_check as live  # noqa: E402
from scripts import live_case_catalog as catalog  # noqa: E402
from app import config, resource_spec, workflows  # noqa: E402


def read_input(graph: dict, at: str):
    node, field = at.split(".", 1)
    value = graph[node]["inputs"][field]
    for _ in range(12):
        if not isinstance(value, list):
            return value
        inputs = graph[str(value[0])]["inputs"]
        key = next(k for k in ("file", "image", "audio", "video", "value", "text")
                   if k in inputs)
        value = inputs[key]
    raise AssertionError(f"输入链没有收敛：{at}")


class LiveCoverageTests(unittest.TestCase):
    def test_every_shipped_template_has_a_case(self):
        self.assertEqual(catalog.coverage_errors(live.CASES, catalog.shipped_apps()), [])

    def test_missing_case_is_a_failure(self):
        errors = catalog.coverage_errors(live.CASES[:-1], catalog.shipped_apps())
        self.assertTrue(any("缺" in error for error in errors))

    def test_duplicate_case_is_a_failure(self):
        errors = catalog.coverage_errors(live.CASES + live.CASES[:1], catalog.shipped_apps())
        self.assertTrue(any("重复" in error for error in errors))

    def test_empty_selection_is_never_success(self):
        with self.assertRaises(ValueError):
            catalog.select_cases([], [])

    def test_unknown_id_is_not_silently_ignored(self):
        with self.assertRaisesRegex(ValueError, "未找到"):
            catalog.select_cases(live.CASES, ["builtin/not-installed"])

    def test_unknown_cli_id_fails_before_contacting_comfy(self):
        with mock.patch("app.comfy.object_info", side_effect=AssertionError("不该联网")):
            with contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(live.main(["--app", "builtin/not-installed"]), 1)

    def test_plan_is_offline_and_reports_actual_count(self):
        out = io.StringIO()
        with mock.patch("app.comfy.object_info", side_effect=AssertionError("不该联网")):
            with contextlib.redirect_stdout(out):
                self.assertEqual(live.main(["--plan"]), 0)
        self.assertEqual(json.loads(out.getvalue())["total"], len(live.CASES))

    def test_quick_and_explicit_selection_keep_request_order_independent(self):
        rows = catalog.select_cases(live.CASES, list(reversed(live.QUICK_IDS)))
        self.assertEqual([row["id"] for row in rows],
                         [row["id"] for row in live.CASES if row["id"] in live.QUICK_IDS])

    def test_harvest_does_not_adopt_an_unrelated_old_video(self):
        inp, out = _HOME / "input", _HOME / "output"
        inp.mkdir(exist_ok=True)
        out.mkdir(exist_ok=True)
        (out / "unrelated-audio.mp4").write_bytes(b"old user video")
        names = {}
        with mock.patch.object(live, "input_dir", return_value=inp):
            with mock.patch.object(live, "output_dir", return_value=out):
                live.harvest_videos([], names)
        self.assertEqual(names, {})
        self.assertFalse((inp / live.DRV_NAME).exists())

    def test_harvest_uses_only_the_successful_result_and_checks_bounds(self):
        inp, out = _HOME / "harvest-input", _HOME / "harvest-output"
        inp.mkdir()
        (out / "run").mkdir(parents=True)
        (out / "run" / "this-audio.mp4").write_bytes(b"current output")
        rows = [{"ok": True, "kind": "video", "subfolder": "run",
                 "file": "this-audio.mp4"},
                {"ok": True, "kind": "video", "subfolder": "../", "file": "outside.mp4"}]
        with mock.patch.object(live, "input_dir", return_value=inp):
            with mock.patch.object(live, "output_dir", return_value=out):
                names = {}
                live.harvest_videos(rows, names)
        self.assertEqual((inp / names["@CTX"]).read_bytes(), b"current output")
        self.assertEqual((inp / names["@DRV"]).read_bytes(), b"current output")

    def test_running_history_with_a_file_is_not_success(self):
        case = {"id": "builtin/test", "kind": "image", "expect": "image", "workflow": "fixture"}
        hit = {"kind": "image", "item": {"filename": "preview.png"}}
        with mock.patch("app.resource_spec.build_request", return_value={"body": {}}):
            with mock.patch("app.workflows.build_workflow", return_value=({}, {})):
                with mock.patch("app.comfy.submit", return_value="prompt-1"):
                    with mock.patch("app.comfy.history", return_value={"status": {"status_str": "running"}}):
                        with mock.patch("app.comfy.outputs_of", return_value=[hit]):
                            row = live.run_case(case, {}, 30)
        self.assertFalse(row["ok"])
        self.assertIn("running", row["detail"])


class SupplementalLandingsTests(unittest.TestCase):
    """期望是逐模板审阅的fixture常量，不从workflow_spec派生期望值。"""

    def check_case(self, case):
        names = {"@IMG": "acceptance-numbered.png", "@WAV": "acceptance-tone.wav",
                 "@CTX": "acceptance-context.mp4"}
        values = live._substitute(case["values"], names)
        refs = live._substitute(case.get("refs", {}), names)
        with mock.patch.object(config, "MODEL_GUARD", False), \
                mock.patch.object(config, "NODE_GUARD", False), \
                mock.patch("app.comfy.object_info", return_value={}):
            composed = resource_spec.build_request(case["kind"], case["id"], values, refs=refs)
            graph, _ = workflows.build_workflow(composed["body"])
        for at, expected in case["expected_inputs"].items():
            self.assertEqual(read_input(graph, at), live._substitute(expected, names),
                             f"{case['id']} 的 {at} 落点或单位转换错误")


def landing_test(case):
    def test(self):
        self.check_case(case)
    return test


for _case in live.CASES:
    if _case.get("expected_inputs"):
        _name = "test_" + _case["id"].split("/")[-1].replace("-", "_")
        setattr(SupplementalLandingsTests, _name, landing_test(_case))


if __name__ == "__main__":
    unittest.main(verbosity=2)
