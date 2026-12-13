# -*- coding: utf-8 -*-
"""H3 本地准备报告（app/h3_setup.py）的判定用例。

这条链路的风险不在渲染，而在「判错」：
- 拿不到执行端时说文件缺失，用户会白下一份 20 GB 的底模；
- 离线说成缺节点，等于把连不上的问题伪装成没装；
- 解析后的私模文件被套上公开仓库地址，点下载会 404；
- 放置目录少了 role 根（text_encoders/…），文件落到 ComfyUI 不认的位置。

所以这里只钉这几条判定，不测 DOM 布局。运行：
  python tests/test_h3_setup.py
"""
from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

if not os.environ.get("SIMPLE_DATA_DIR"):
    _TEMP_ROOT = Path(tempfile.mkdtemp(prefix="h3_setup_test_"))
    os.environ["SIMPLE_HOME"] = ""
    os.environ["SIMPLE_DATA_DIR"] = str(_TEMP_ROOT / "data")
    os.environ["SIMPLE_CANVAS_DIR"] = str(_TEMP_ROOT / "data" / "canvases")

from app import h3_setup  # noqa: E402


def _object_info(files: dict[str, list[str]]) -> dict:
    """按 ComfyUI 的真实形状造 object_info：input.required[key] = [选项, {...}]。"""
    return {
        "UNETLoader": {"input": {"required": {"unet_name": [files.get("unet", []), {}]}}},
        "CLIPLoader": {"input": {"required": {"clip_name": [files.get("clip", []), {}]}}},
        "VAELoader": {"input": {"required": {"vae_name": [files.get("vae", []), {}]}}},
        "LoraLoaderModelOnly": {"input": {"required": {"lora_name": [files.get("lora", []), {}]}}},
    }


class LoaderOptionsTests(unittest.TestCase):
    def test_options_are_the_first_list(self):
        info = _object_info({"unet": ["a.safetensors", "b.safetensors"]})
        out = h3_setup.loader_options(info)
        self.assertEqual(out["unet"], ["a.safetensors", "b.safetensors"])
        self.assertEqual(out["clip"], [])

    def test_no_object_info_gives_empty_table(self):
        self.assertEqual(h3_setup.loader_options(None), {})

    def test_match_is_case_and_slash_insensitive(self):
        self.assertEqual(
            h3_setup._option_match("Qwen/x.safetensors", ["qwen\\X.safetensors"]),
            "qwen\\X.safetensors")


class CanonicalTests(unittest.TestCase):
    def test_public_name_gets_download_url(self):
        row = h3_setup._canonical(
            "h3-base-model.safetensors",
            "diffusion_models/minimax_h3_ref2va_pruned_int8_convrot.safetensors")
        self.assertTrue(row["downloadable"])
        self.assertIn("huggingface.co/", row["url"])
        self.assertIn("minimax_h3_ref2va_pruned_int8_convrot.safetensors", row["url"])

    def test_private_file_gets_no_url_and_drops_remote(self):
        row = h3_setup._canonical(
            "h3-base-model.safetensors",
            "diffusion_models/Cobijada_H3_Hybrid_Uncensored_int8.safetensors")
        self.assertFalse(row["downloadable"])
        self.assertNotIn("url", row)
        self.assertNotIn("remote", row)

    def test_lora_without_public_source_is_not_downloadable(self):
        row = h3_setup._canonical(
            "model-weights-9.safetensors",
            "loras/minimax_h3_ref2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors")
        self.assertFalse(row["downloadable"])
        self.assertNotIn("url", row)

    def test_unknown_placeholder_is_none(self):
        self.assertIsNone(h3_setup._canonical("no-such-placeholder", "x.safetensors"))


class DirTests(unittest.TestCase):
    def test_role_root_is_prefixed(self):
        with mock.patch.object(h3_setup.dependency_check, "role_dirs",
                               side_effect=lambda role: {"unet": ["diffusion_models"],
                                                         "clip": ["text_encoders"]}.get(role, [])):
            self.assertEqual(h3_setup._dir_of("H3/a.safetensors", "unet"), "diffusion_models/H3")
            self.assertEqual(h3_setup._dir_of("Qwen/b.safetensors", "clip"), "text_encoders/Qwen")
            # 已经在 role 根下面：不重复叠一层
            self.assertEqual(h3_setup._dir_of("text_encoders/Qwen/c.safetensors", "clip"),
                             "text_encoders/Qwen")
            # 裸文件名：只给 role 根，文件由下载接口自己拼
            self.assertEqual(h3_setup._dir_of("d.safetensors", "unet"), "diffusion_models")


class ReportStateTests(unittest.TestCase):
    def _report(self, online, info, disk, app="builtin/h3-lossless"):
        from app import comfy

        with mock.patch.object(comfy, "online", return_value=online), \
                mock.patch.object(comfy, "object_info", return_value=info), \
                mock.patch.object(h3_setup.dependency_check, "scan_models", return_value=disk):
            return h3_setup.report(app)

    def test_offline_without_any_dir_reports_unknown_not_missing(self):
        out = self._report(False, None, {})
        self.assertEqual(out["executor"]["state"], "offline")
        self.assertTrue(out["weights"])
        for row in out["weights"]:
            self.assertEqual(row["state"], "unknown", row["file"])
        self.assertTrue(all(node["state"] == "unknown" for node in out["nodes"]))
        self.assertEqual(out["summary"]["weights_missing"], 0)
        self.assertEqual(out["capabilities"][0]["state"], "unknown")

    def test_offline_with_dirs_marks_absent_files_missing(self):
        disk = {"something_else.safetensors": [{"path": "D:/m/something_else.safetensors",
                                                "size": 1}]}
        out = self._report(False, None, disk)
        states = {row["state"] for row in out["weights"]}
        self.assertEqual(states, {"missing"})
        missing = [row for row in out["weights"] if row["state"] == "missing"]
        spec_files = {h3_setup._base(row["file"]).lower(): row
                      for row in (h3_setup.spec().get("weights") or {}).values()}
        # 只有「解析后的文件与清单公开文件同名」才允许给下载地址；
        # 本地私模（改过名的底模、仓库里没有的 8 步 LoRA）一律不给。
        for row in missing:
            if not row.get("url"):
                continue
            spec_row = spec_files.get(h3_setup._base(row["file"]).lower())
            self.assertIsNotNone(spec_row, row["file"])
            self.assertTrue(spec_row.get("remote"), row["file"])
            self.assertIn(spec_row["remote"], row["url"])

    def test_online_loader_options_decide_ready_and_use_disk_size(self):
        # 模板解析出来的文件名随 model_map / 测试夹具而变：先用离线报告取实际值，
        # 再拿它造 loader 选项表，避免把某台机器上的映射写死进断言。
        probe = self._report(False, None, {})
        names: dict[str, list[str]] = {}
        disk: dict[str, list[dict]] = {}
        for row in probe["weights"]:
            names.setdefault(row["role"], []).append(row["value"])
            base = h3_setup._base(row["value"])
            disk.setdefault(base.lower(), []).append(
                {"path": "D:/m/" + base, "size": 123456})
        out = self._report(True, _object_info(names), disk)
        self.assertEqual(out["executor"]["state"], "online")
        for row in out["weights"]:
            self.assertEqual(row["state"], "ready", row["file"])
        sizes = {row["file"]: row["size"] for row in out["weights"]}
        self.assertIn(123456, sizes.values())
        self.assertEqual(out["summary"]["weights_missing"], 0)

    def test_online_without_option_match_marks_missing(self):
        info = _object_info({"unet": ["other.safetensors"]})
        out = self._report(True, info, {})
        states = {row["state"] for row in out["weights"]}
        # 有选项表但没命中 = 缺失；loader 都没给选项的类别退回磁盘索引 = unknown
        self.assertNotIn("ready", states)
        self.assertIn("missing", states)
        self.assertGreater(out["summary"]["weights_missing"], 0)

    def test_unknown_app_falls_back_to_all_capabilities(self):
        out = self._report(False, None, {}, app="builtin/h3-not-a-thing")
        self.assertEqual(len(out["capabilities"]), 5)

    def test_spec_rows_are_complete(self):
        weights = h3_setup.spec().get("weights") or {}
        self.assertTrue(weights)
        for key, row in weights.items():
            self.assertTrue(row.get("file"), key)
            self.assertTrue(row.get("title"), key)
            if row.get("remote"):
                self.assertGreater(int(row.get("size") or 0), 0, key)


class PanelDeclaredTests(unittest.TestCase):
    """依赖面板也走这份清单：不能再把 `model-weights-3.safetensors` 当文件名报出去。"""

    GRAPH = {
        "1": {"class_type": "UNETLoader",
              "inputs": {"unet_name": "h3-base-model.safetensors"}},
        "2": {"class_type": "CLIPLoader",
              "inputs": {"clip_name": "h3-text-encoder.safetensors"}},
        "3": {"class_type": "LoraLoaderModelOnly",
              "inputs": {"lora_name": "model-weights-9.safetensors"}},
    }

    def test_placeholders_resolve_to_real_files_with_title_and_url(self):
        # 固定一份公开映射，不依赖本机 .env（测试夹具会把占位符映射到 fake_*）
        table = {
            "h3-base-model.safetensors": "minimax_h3_ref2va_pruned_int8_convrot.safetensors",
            "h3-text-encoder.safetensors": "qwen3vl_32b_minimax_h3_int8_convrot.safetensors",
            "model-weights-9.safetensors":
                "minimax_h3_ref2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors",
        }
        with mock.patch.object(h3_setup.workflow_models, "mapping", return_value=table):
            rows = h3_setup.panel_declared(self.GRAPH)["models"]
        files = {row["file"] for row in rows}
        self.assertNotIn("h3-base-model.safetensors", files)
        base = next(row for row in rows if row["role"] == "unet")
        self.assertEqual(h3_setup._base(base["file"]),
                         "minimax_h3_ref2va_pruned_int8_convrot.safetensors")
        self.assertTrue(base["title"])
        self.assertTrue(base["url"])
        self.assertTrue(base["dir"].startswith("diffusion_models/"))
        self.assertGreater(int(base["size"] or 0), 0)

    def test_lora_without_public_source_has_no_url(self):
        rows = h3_setup.panel_declared(self.GRAPH)["models"]
        lora = next(row for row in rows if row["role"] == "lora")
        self.assertFalse(lora["url"])

    def test_unmapped_placeholder_is_not_invented(self):
        with mock.patch.object(h3_setup.workflow_models, "mapping", return_value={}):
            rows = h3_setup.panel_declared(self.GRAPH)["models"]
        self.assertEqual(rows, [])


class DependencyJudgeTests(unittest.TestCase):
    def test_subdir_file_name_matches_disk_index(self):
        """`Qwen\\x.safetensors` 也要能在按文件名建的磁盘索引里命中。"""
        from app import dependency_check

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / "text_encoders" / "Qwen" / "enc.safetensors"
            target.parent.mkdir(parents=True)
            target.write_bytes(b"x")
            index = {"enc.safetensors": [{"path": str(target), "role": "clip",
                                          "size": 1, "root": tmp}]}
            with mock.patch.object(dependency_check, "role_dirs",
                                   return_value=["text_encoders"]), \
                    mock.patch.object(dependency_check, "layout",
                                      return_value={"role_dirs": {"clip": ["text_encoders"]}}):
                row = dependency_check._judge_model(
                    {"file": "Qwen/enc.safetensors", "role": "clip"}, index, {}, root)
        self.assertEqual(row["status"], "ready")
        self.assertEqual(row["found"], str(target))


if __name__ == "__main__":
    unittest.main(verbosity=2)
