# -*- coding: utf-8 -*-
"""公共素材引用（图/视频/音频 node:<id>）后端口径：

- 驱动母带 / 整曲参考图按画布源节点当前素材解析（改源自动跟随）；
- 导演稿 PATCH 同步公共素材引用清单（换引用清已备文件名，幂等不误报 changed）。

运行：python -m unittest tests.test_longform_shared_media
"""
from __future__ import annotations

import os
import pathlib
import sys
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = pathlib.Path(tempfile.mkdtemp(prefix="longform_shared_media_test_"))
os.environ.setdefault("SIMPLE_HOME", "")
os.environ.setdefault("SIMPLE_DATA_DIR", str(_TMP / "data"))
os.environ.setdefault("SIMPLE_CANVAS_DIR", str(_TMP / "data" / "canvases"))

from app import longform, longform_plan  # noqa: E402


def _canvas(nodes):
    return {"id": "cv1", "nodes": nodes}


class DriveAudioNodeRefTests(unittest.TestCase):
    def test_job_ref_path_resolves_current_node_media(self):
        nodes = [{"id": "aud1", "type": "image", "finalUrl": "/assets/input/v2.wav",
                  "images": [{"url": "/assets/input/v1.wav", "kind": "audio"},
                             {"url": "/assets/input/v2.wav", "kind": "audio"}]}]
        job = {"canvas_id": "cv1", "audio": {"url": "node:aud1"}}
        with tempfile.TemporaryDirectory(prefix="lf_ref_path_") as tmp:
            files = {"/assets/input/v1.wav": pathlib.Path(tmp) / "v1.wav",
                     "/assets/input/v2.wav": pathlib.Path(tmp) / "v2.wav"}
            files["/assets/input/v1.wav"].write_bytes(b"previous master")
            files["/assets/input/v2.wav"].write_bytes(b"current master")
            with mock.patch("app.canvas_store.load_canvas", return_value=_canvas(nodes)), \
                    mock.patch.object(longform, "_ref_path",
                                      side_effect=lambda item: files[item["url"]]) as rp:
                path = longform._job_ref_path(job, job["audio"])
            self.assertEqual(path, files["/assets/input/v2.wav"], "驱动母带跟随源节点最终版")
            self.assertEqual(path.read_bytes(), b"current master")
            rp.assert_called_once_with({"url": "/assets/input/v2.wav"})

    def test_job_ref_path_missing_node_errors_clearly(self):
        job = {"canvas_id": "cv1", "audio": {"url": "node:gone"}}
        with mock.patch("app.canvas_store.load_canvas", return_value=_canvas([])):
            with self.assertRaises(longform.LongformError):
                longform._job_ref_path(job, job["audio"])

    def test_plain_url_passthrough(self):
        job = {"canvas_id": "cv1"}
        with tempfile.TemporaryDirectory(prefix="lf_ref_path_") as tmp:
            expected = pathlib.Path(tmp) / "plain.mp3"
            expected.write_bytes(b"plain source")
            with mock.patch.object(longform, "_ref_path", return_value=expected) as rp:
                path = longform._job_ref_path(job, {"url": "/a/b.mp3"})
            self.assertEqual(path, expected)
            self.assertEqual(path.read_bytes(), b"plain source")
            rp.assert_called_once_with({"url": "/a/b.mp3"})


class HeaderPatchSharedMediaTests(unittest.TestCase):
    def _job(self):
        return {"status": "staged", "prompt": "", "total_seconds": 15,
                "images": [{"url": "node:img1"}], "videos": [], "audios": [],
                "image_files": ["old.png"], "video_files": [], "audio_files": [],
                "audio": {"url": "node:aud1", "local": "/tmp/x.wav"},
                "segments": [{"index": 1, "start": 0, "end": 15, "duration": 15,
                              "status": "pending", "prompt": "", "images": None}]}

    def test_patch_syncs_buckets_and_clears_prepared_files(self):
        job = self._job()
        res = longform_plan.apply_edit(job, {
            "images": [{"url": "node:img2"}],
            "videos": [{"url": "node:vid1"}],
            "audios": [{"url": "/assets/input/voice.wav"}],
            "audio": {"url": "node:aud2"},
        })
        self.assertTrue(res["changed"])
        self.assertEqual(job["images"], [{"url": "node:img2"}])
        self.assertEqual(job["videos"], [{"url": "node:vid1"}])
        self.assertEqual(job["audios"], [{"url": "/assets/input/voice.wav"}])
        self.assertEqual(job["image_files"], [], "换引用要清已备文件名，准备期按新引用重备")
        self.assertEqual(job["audio"]["url"], "node:aud2")
        self.assertNotIn("local", job["audio"], "换母带清旧本地缓存")

    def test_patch_same_refs_idempotent(self):
        job = self._job()
        job["status"] = "done"
        job["segments"][0]["status"] = "succeeded"
        job["segments"][0]["video_file"] = "a.mp4"
        res = longform_plan.apply_edit(job, {
            "images": [{"url": "node:img1"}], "videos": [], "audios": [],
            "audio": {"url": "node:aud1"},
        })
        self.assertFalse(res["changed"], "引用没变不误报 changed（重烧前 PATCH 可放心调）")
        self.assertEqual(job["image_files"], ["old.png"])


class LongformResourceSpecTests(unittest.TestCase):
    def test_longform_node_has_no_bogus_unbound_workflow_warning(self):
        from app import resource_spec
        img = {"id": "img1", "type": "image", "images": [{"url": "/assets/input/a.png"}]}
        aud = {"id": "aud1", "type": "image", "images": [{"url": "/assets/input/a.wav", "kind": "audio"}]}
        lf_node = {"id": "lf1", "type": "longform", "recipeId": "h3-multiref"}
        conns = [{"from": "img1", "to": "lf1"}, {"from": "aud1", "to": "lf1"}]
        res = resource_spec.resolve(lf_node, conns, {"img1": img, "aud1": aud, "lf1": lf_node})
        self.assertTrue(res["tool"]["compatible"], "长视频节点走配方编排，不应误报未绑定视频工作流")
        self.assertFalse(any("未绑定" in str(c.get("message") or "") for c in res["conflicts"]))


if __name__ == "__main__":
    unittest.main()
