# -*- coding: utf-8 -*-
"""Tela Studio 通道（A）+ native 契约扩宽（C）+ 共享锁 的用例。

不联网、不起服务：HTTP 执行层用 monkeypatch 假桩；目录/校验/命令拼装都是纯函数。
运行：python tests/test_tela_studio.py
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

# 测试绝不碰用户数据：无条件指向临时根（用户机器上 SIMPLE_HOME 可能指向真实数据根）。
_TEMP_ROOT = Path(tempfile.mkdtemp(prefix="tela-studio-test-"))
os.environ["SIMPLE_HOME"] = str(_TEMP_ROOT)
os.environ["SIMPLE_DATA_DIR"] = str(_TEMP_ROOT / "data")
os.environ["SIMPLE_ASSET_DIR"] = str(_TEMP_ROOT / "assets")
os.environ["SIMPLE_LOG_DIR"] = str(_TEMP_ROOT / "logs")

from app import (config, gen_api, gen_catalog, native_models, native_runner,  # noqa: E402
                 tela_lock, tela_runner, tela_studio, tasks)


def _enable_tela(base: str = "http://127.0.0.1:17860") -> None:
    path = tela_studio.settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"enabled": True, "base": base}), encoding="utf8")
    gen_catalog.invalidate()


def _disable_tela() -> None:
    path = tela_studio.settings_path()
    if path.exists():
        path.unlink()
    os.environ.pop("SIMPLE_TELA_STUDIO_BASE", None)
    gen_catalog.invalidate()


class TelaCatalogTests(unittest.TestCase):
    def setUp(self) -> None:
        _disable_tela()

    def tearDown(self) -> None:
        _disable_tela()

    def test_disabled_by_default(self) -> None:
        self.assertFalse(tela_studio.enabled())
        self.assertEqual(tela_studio.rows(), [])
        ids = {row.get("id") for row in gen_catalog.providers()}
        self.assertNotIn("tela-studio", ids)

    def test_enabled_adds_provider_and_models(self) -> None:
        _enable_tela()
        self.assertTrue(tela_studio.enabled())
        providers = {row.get("id"): row for row in gen_catalog.providers()}
        self.assertIn("tela-studio", providers)
        self.assertEqual(providers["tela-studio"]["billing"], "free")
        self.assertEqual(providers["tela-studio"]["source_kind"], "local")
        self.assertEqual(providers["tela-studio"]["base"], "http://127.0.0.1:17860")

        rows = gen_catalog.models(provider="tela-studio")
        by_id = {row["id"]: row for row in rows}
        ui = {row["id"]: row for row in gen_api.models(provider="tela-studio")["models"]}
        self.assertIn("tela-studio/video", by_id)
        self.assertIn("tela-studio/swap", by_id)
        self.assertIn("tela-studio/image", by_id)
        self.assertIn("tela-studio/upscale-image", by_id)
        self.assertIn("tela-studio/upscale-video", by_id)
        self.assertEqual(ui["tela-studio/video"]["output_kind"], "video")
        self.assertEqual(ui["tela-studio/swap"]["output_kind"], "video")
        self.assertEqual(ui["tela-studio/image"]["output_kind"], "image")
        self.assertEqual(ui["tela-studio/upscale-video"]["output_kind"], "video")
        self.assertEqual(by_id["tela-studio/video"]["source_kind"], "local")
        self.assertEqual(by_id["tela-studio/video"]["billing"], "free")
        # 声明式模型没有工作流落点
        self.assertNotIn("request", by_id["tela-studio/video"])

    def test_env_base_enables_provider(self) -> None:
        os.environ["SIMPLE_TELA_STUDIO_BASE"] = "http://localhost:17861/"
        gen_catalog.invalidate()
        self.assertTrue(tela_studio.enabled())
        self.assertEqual(tela_studio.base(), "http://localhost:17861")


class TelaBuildTests(unittest.TestCase):
    def test_video_defaults_and_refs(self) -> None:
        req = tela_studio.build("tela-studio/video", {
            "prompt": "小猫跳舞",
            "params": {"submode": "multiref", "seconds": 8},
            "refs": {"images": [{"url": "/assets/input/a.png"}],
                     "videos": ["/assets/input/v.mp4"], "audios": ["/assets/input/a.wav"]},
        })
        self.assertEqual(req["provider"], "tela-studio")
        self.assertEqual(req["model_key"], "video")
        self.assertEqual(req["type"], "video")
        self.assertEqual(req["params"]["submode"], "multiref")
        self.assertEqual(req["params"]["seconds"], 8.0)
        self.assertEqual(req["params"]["aspect_ratio"], "16:9")
        self.assertEqual(req["params"]["seed"], -1)
        self.assertEqual(req["refs"]["videos"], ["/assets/input/v.mp4"])

    def test_prompt_refs_normalized_for_tela(self) -> None:
        req = tela_studio.build("tela-studio/video", {
            "prompt": "@C01 {{Mixed 1}} 回头，场景 (Mixed 4)",
            "params": {"submode": "multiref", "seconds": 2},
            "refs": {"images": ["/assets/input/a.png"]},
        })
        self.assertEqual(req["prompt"], "@C01 <Picture 1> 回头，场景 <Picture 4>")
        raw = tela_studio.build("tela-studio/video", {
            "prompt": "{{Mixed 1}} 原样", "ref_convert": False,
            "params": {"submode": "multiref", "seconds": 2},
            "refs": {"images": ["/assets/input/a.png"]},
        })
        self.assertEqual(raw["prompt"], "{{Mixed 1}} 原样")

    def test_video_rejects_bad_values(self) -> None:
        with self.assertRaises(ValueError):
            tela_studio.build("tela-studio/video", {"prompt": "x", "params": {"bogus": 1}})
        with self.assertRaises(ValueError):
            tela_studio.build("tela-studio/video", {"prompt": "x", "params": {"submode": "nope"}})
        with self.assertRaises(ValueError):
            tela_studio.build("tela-studio/video", {"prompt": "x", "params": {"seconds": 601}})
        with self.assertRaises(ValueError):
            tela_studio.build("tela-studio/video", {"prompt": "  "})
        with self.assertRaises(ValueError):
            tela_studio.build("tela-studio/video", {"prompt": "x",
                                                    "refs": {"images": ["/a.png"] * 10}})

    def test_duration_allows_more_than_15s(self) -> None:
        """Tela 自己按 1–600 秒收：画布声明别把上限卡在 15s（用户：「要大于 15s」）。"""
        decl = tela_studio.MODELS["video"]["params"]["seconds"]
        self.assertEqual(decl["min"], 1)
        self.assertGreaterEqual(decl["max"], 600)
        req = tela_studio.build("tela-studio/video",
                                {"prompt": "x", "params": {"seconds": 24}})
        self.assertEqual(req["params"]["seconds"], 24.0)

    def test_seed_range_message_states_bounds(self) -> None:
        """画布 H3 的 64 位种子直传 Tela 会超范围：报错要说清范围，默认 -1 放行。"""
        with self.assertRaises(ValueError) as ctx:
            tela_studio.build("tela-studio/video",
                              {"prompt": "x", "params": {"seed": 6172955330788830}})
        self.assertIn("4294967295", str(ctx.exception))
        req = tela_studio.build("tela-studio/video", {"prompt": "x", "params": {}})
        self.assertEqual(req["params"]["seed"], -1)

    def test_submode_rules(self) -> None:
        ok = tela_studio.build("tela-studio/video", {
            "prompt": "x", "params": {"submode": "fl2va"},
            "refs": {"images": ["/a.png", "/b.png"]}})
        self.assertEqual(len(ok["refs"]["images"]), 2)
        with self.assertRaises(ValueError):
            tela_studio.build("tela-studio/video", {
                "prompt": "x", "params": {"submode": "fl2va"}, "refs": {"images": ["/a.png"] * 3}})
        with self.assertRaises(ValueError):
            tela_studio.build("tela-studio/video", {
                "prompt": "x", "params": {"submode": "fl2va"},
                "refs": {"images": ["/a.png"], "videos": ["/v.mp4"]}})
        with self.assertRaises(ValueError):
            tela_studio.build("tela-studio/video", {"prompt": "x", "params": {"submode": "multiref"}})
        # 选项带中文标签（{"value","label"}）时校验仍按 value 走
        labelled = tela_studio.build("tela-studio/video", {
            "prompt": "x", "params": {"submode": "multiref"}, "refs": {"images": ["/a.png"]}})
        self.assertEqual(labelled["params"]["submode"], "multiref")
        labels = [o.get("label") for o in tela_studio.MODELS["video"]["params"]["submode"]["options"]]
        self.assertIn("多参合拍", labels)

    def test_swap_requires_guide_and_role(self) -> None:
        with self.assertRaises(ValueError):
            tela_studio.build("tela-studio/swap", {"prompt": "", "refs": {"images": ["/a.png"]}})
        with self.assertRaises(ValueError):
            tela_studio.build("tela-studio/swap", {"prompt": "", "refs": {"videos": ["/v.mp4"]}})
        req = tela_studio.build("tela-studio/swap", {
            "prompt": "保持背景", "params": {"swap_engine": "viggle_swap"},
            "refs": {"images": ["/a.png", "/b.png"], "videos": ["/v.mp4"]}})
        self.assertEqual(req["model_key"], "swap")
        self.assertEqual(req["params"]["swap_engine"], "viggle_swap")

    def test_upscale_requires_source(self) -> None:
        with self.assertRaises(ValueError):
            tela_studio.build("tela-studio/upscale-video", {"params": {}})
        req = tela_studio.build("tela-studio/upscale-video", {
            "refs": {"videos": ["/v.mp4"]}, "params": {"upscaler": "seedvr2-7b", "scale": 4}})
        self.assertEqual(req["params"]["upscaler"], "seedvr2-7b")
        self.assertEqual(req["params"]["scale"], 4.0)
        self.assertEqual(req["type"], "video")
        with self.assertRaises(ValueError):
            tela_studio.build("tela-studio/upscale-image", {"refs": {"images": ["/a.png", "/b.png"]}})

    def test_unknown_model(self) -> None:
        with self.assertRaises(ValueError):
            tela_studio.build("tela-studio/nope", {})


class TelaRunnerTests(unittest.TestCase):
    def test_base_must_be_loopback(self) -> None:
        _enable_tela("http://192.168.1.9:17860")
        try:
            with self.assertRaises(RuntimeError):
                tela_runner._checked_base()
        finally:
            _disable_tela()
        _enable_tela("http://localhost:17860")
        self.assertEqual(tela_runner._checked_base(), "http://localhost:17860")
        _disable_tela()

    def test_bodies_map_canvas_contract(self) -> None:
        video_req = {"prompt": "p", "params": {
            "submode": "standard", "aspect_ratio": "9:16", "megapixels": "1.5",
            "seconds": 5.0, "steps": 8, "cfg": 2.0, "seed": 7}}
        refs = {"images": ["/a.png"], "videos": ["/v.mp4"], "audios": ["/x.wav"]}
        ep, body = tela_runner._video_body(video_req, refs)
        self.assertEqual(ep, "/api/generate/video")
        self.assertEqual(body["aspect"], "9:16")
        self.assertEqual(body["mp"], "1.5")
        self.assertEqual(body["seconds"], 5.0)
        self.assertEqual(body["steps"], 8)
        self.assertEqual(body["seed"], 7)
        # standard 只认单图；素材一多就自动升级多参合拍，否则参考图会被 Tela 整段丢掉
        self.assertEqual(body["video_submode"], "multiref")
        self.assertEqual(body["ref_items"], ["/a.png", "/v.mp4", "/x.wav"])

        single = {**video_req, "params": {**video_req["params"]}}
        _, s_body = tela_runner._video_body(single, {"images": ["/a.png"], "videos": [], "audios": []})
        self.assertEqual(s_body["video_submode"], "standard")
        self.assertEqual(s_body["ref_image"], "/a.png")
        self.assertEqual(s_body["ref_items"], [])
        _, t2v_body = tela_runner._video_body(single, {"images": [], "videos": [], "audios": []})
        self.assertEqual(t2v_body["video_submode"], "standard")
        self.assertEqual(t2v_body["ref_image"], "")

        many = {"prompt": "p", "params": {**video_req["params"]}}
        _, m_body = tela_runner._video_body(many, {"images": ["/1.png"] * 6, "videos": [], "audios": []})
        self.assertEqual(m_body["video_submode"], "multiref")
        self.assertEqual(len(m_body["ref_items"]), 6)

        fl_req = {**video_req, "params": {**video_req["params"], "submode": "fl2va"}}
        _, fl_body = tela_runner._video_body(fl_req, {"images": ["/f.png", "/l.png"]})
        self.assertEqual(fl_body["first_frame"], "/f.png")
        self.assertEqual(fl_body["last_frame"], "/l.png")
        self.assertNotIn("ref_items", fl_body)

        swap_req = {"prompt": "c", "params": {
            "swap_engine": "ref2va", "aspect_ratio": "auto", "megapixels": "auto",
            "duration_mode": "full", "seed": 3}}
        ep, body = tela_runner._swap_body(swap_req, {"images": ["/r.png", "/e.png"],
                                                     "videos": ["/g.mp4"]})
        self.assertEqual(ep, "/api/generate/swap")
        self.assertEqual(body["guide_video"], "/g.mp4")
        self.assertEqual(body["role_image"], "/r.png")
        self.assertEqual(body["extra_ref_images"], ["/e.png"])
        self.assertEqual(body["custom_prompt"], "c")
        self.assertEqual(body["duration_mode"], "full")

        img_req = {"prompt": "p", "params": {
            "aspect_ratio": "4:3", "megapixels": "8mp", "steps": 6, "cfg": 1.0, "seed": -1}}
        ep, body = tela_runner._image_body(img_req, {"images": ["/a.png"]})
        self.assertEqual(ep, "/api/generate/image")
        self.assertEqual(body["megapixels"], "8mp")
        self.assertEqual(body["ref_images"], ["/a.png"])

        up_req = {"model_key": "upscale-video", "type": "video",
                  "params": {"upscaler": "relayvsr", "scale": 2.0, "seed": -1}}
        ep, body = tela_runner._upscale_body(up_req, {"videos": ["/v.mp4"]})
        self.assertEqual(ep, "/api/generate/upscale")
        self.assertEqual(body["input_path"], "/v.mp4")
        self.assertEqual(body["upscaler"], "relayvsr")

    def test_execute_polls_progress_and_returns_output(self) -> None:
        _enable_tela()
        calls: list[tuple[str, str]] = []
        polls = {"n": 0}

        def fake_call(method, url, label, timeout=15, **kw):
            calls.append((method, url))
            if url.endswith("/api/status"):
                return {"ok": True}
            if url.endswith("/api/generate/video"):
                return {"ok": True, "tasks": [{"id": "t1"}]}
            if "/api/history/t1" in url:
                polls["n"] += 1
                if polls["n"] == 1:
                    return {"task": {"id": "t1", "status": "running",
                                     "progress_text": "采样 1/20"}}
                return {"task": {"id": "t1", "status": "done",
                                 "output_rel": "videos/out.mp4"}}
            raise AssertionError(url)

        seen: list[dict] = []
        folder = Path(tempfile.mkdtemp(prefix="tela-run-"))
        out = folder / "render.mp4"
        out.write_bytes(b"stub")

        with mock.patch.object(tela_runner, "_call", side_effect=fake_call), \
                mock.patch.object(tela_runner, "_compose", return_value=("/api/generate/video", {"prompt": "p"})), \
                mock.patch.object(tela_runner, "_download",
                                  side_effect=lambda cur, item, f: (f / "render.mp4").write_bytes(b"stub") or (f / "render.mp4")), \
                mock.patch.object(tela_runner.time, "sleep"):
            got = tela_runner._execute("task_x", {"model_key": "video"}, lambda tid, **kw: seen.append(kw),
                                       lambda: False, folder)
        self.assertIsNotNone(got)
        self.assertTrue(any(kw.get("progress", {}).get("text") == "采样 1/20" for kw in seen))
        self.assertIn(("POST", "http://127.0.0.1:17860/api/generate/video"), calls)
        _disable_tela()

    def test_execute_failure_surfaces_reason(self) -> None:
        _enable_tela()

        def fake_call(method, url, label, timeout=15, **kw):
            if url.endswith("/api/status"):
                return {"ok": True}
            if url.endswith("/api/generate/video"):
                return {"ok": True, "tasks": [{"id": "t2"}]}
            return {"task": {"id": "t2", "status": "failed", "error": "显存不足"}}

        with mock.patch.object(tela_runner, "_call", side_effect=fake_call), \
                mock.patch.object(tela_runner, "_compose", return_value=("/api/generate/video", {})), \
                mock.patch.object(tela_runner.time, "sleep"):
            with self.assertRaises(RuntimeError) as ctx:
                tela_runner._execute("task_y", {"model_key": "video"}, lambda *a, **k: None,
                                     lambda: False, Path(tempfile.mkdtemp(prefix="tela-fail-")))
        self.assertIn("显存不足", str(ctx.exception))
        _disable_tela()

    def test_run_lands_output_and_finishes_task(self) -> None:
        config.OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
        updates: list[dict] = []
        fake_path = Path(tempfile.mkdtemp(prefix="tela-res-")) / "render.mp4"
        fake_path.write_bytes(b"\x00\x00\x00\x18ftypisom" + b"\x00" * 16)

        def fake_execute(task_id, request, update, cancelled, folder):
            target = folder / "render.mp4"
            target.write_bytes(fake_path.read_bytes())
            return target

        with mock.patch.object(tela_runner, "_execute", side_effect=fake_execute):
            tela_runner.run("task_ok", {"type": "video", "prompt": "p", "params": {}},
                            lambda tid, **kw: updates.append(kw), lambda tid: False)
        final = config.OUTPUT_DIR / "task_ok.mp4"
        self.assertTrue(final.is_file())
        done = [u for u in updates if u.get("status") == "succeeded"]
        self.assertEqual(len(done), 1)
        self.assertEqual(done[0]["result"]["videos"], ["/assets/output/task_ok.mp4"])
        final.unlink()

    def test_download_prefers_result_url_folder(self) -> None:
        seen: list[str] = []

        class FakeResp:
            status_code = 200

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def iter_bytes(self, n):
                yield b"\x00\x00\x00\x18ftypisom"

        def fake_stream(method, url, **kw):
            seen.append(url)
            return FakeResp()

        folder = Path(tempfile.mkdtemp(prefix="tela-dl-"))
        with mock.patch.object(tela_runner.httpx, "stream", side_effect=fake_stream):
            tela_runner._download("http://127.0.0.1:17860", {
                "output_rel": "out.mp4",
                "result_url": "/outputs/videos/out.mp4",
            }, folder)
        self.assertEqual(seen, ["http://127.0.0.1:17860/outputs/videos/out.mp4"])

    def test_shared_lock_with_native(self) -> None:
        self.assertIs(native_runner._DEVICE, tela_lock.LOCK)
        self.assertIs(tela_runner.LOCK, tela_lock.LOCK)


class NativeContractTests(unittest.TestCase):
    def test_video_contract_widened(self) -> None:
        model = native_models.describe("video")
        self.assertEqual(model["inputs"]["images"]["max"], 9)
        self.assertEqual(model["inputs"]["videos"]["max"], 1)
        self.assertEqual(model["inputs"]["audios"]["max"], 1)
        self.assertEqual(model["params"]["duration"]["type"], "int")
        self.assertEqual(model["params"]["cfg"]["type"], "number")
        self.assertEqual(native_models.describe("image")["inputs"]["images"]["max"], 9)

    def test_build_accepts_new_refs_and_params(self) -> None:
        found = {"video": (Path("C:/models"), Path("C:/models/ckpt.safetensors"), None)}
        with mock.patch.object(native_models, "discover", return_value=found):
            req = native_models.build("native/video", {
                "prompt": "p",
                "params": {"duration": 8, "cfg": 2.5},
                "refs": {"images": ["/assets/input/a.png"],
                         "videos": ["/assets/input/v.mp4"],
                         "audios": ["/assets/input/x.wav"]},
            })
            self.assertEqual(req["params"]["duration"], 8)
            self.assertEqual(req["params"]["cfg"], 2.5)
            self.assertEqual(req["refs"]["audios"], ["/assets/input/x.wav"])
            with self.assertRaises(ValueError):
                native_models.build("native/video", {"prompt": "p", "params": {"duration": 0}})
            with self.assertRaises(ValueError):
                native_models.build("native/video", {"prompt": "p", "params": {"cfg": 99}})
            with self.assertRaises(ValueError):
                native_models.build("native/video", {
                    "prompt": "p", "refs": {"audios": ["/a.wav", "/b.wav"]}})
        with self.assertRaises(ValueError):
            native_models.build("native/video", {"prompt": "p", "params": {"duration": 5}})

    def test_command_passes_full_refs_and_cfg(self) -> None:
        found = {"video": (Path("C:/models"), Path("C:/models/ckpt.safetensors"), None)}
        req = {"model_id": "native/video", "type": "video", "prompt": "p",
               "params": {"aspect_ratio": "16:9", "steps": 20, "seed": 7,
                          "duration": 10, "cfg": 2.5},
               "refs": {"images": ["/assets/input/a.png"],
                        "videos": ["/assets/input/v.mp4"],
                        "audios": ["/assets/input/x.wav"]}}
        with mock.patch.object(native_models, "discover", return_value=found), \
                mock.patch.object(native_runner, "_media", side_effect=lambda url, kind: url), \
                mock.patch("app.native_setup.executable", return_value=Path("C:/tela/bin/tela.exe")):
            args = native_runner._command(req, Path("C:/tmp/out.mp4"))
        self.assertEqual(args[0], str(Path("C:/tela/bin/tela.exe")))
        self.assertEqual(args[1], "render")
        self.assertIn("--cfg", args)
        self.assertEqual(args[args.index("--cfg") + 1], "2.5")
        self.assertEqual(args[args.index("--frames") + 1], "240")
        refs = [args[i + 1] for i, a in enumerate(args) if a == "--ref"]
        self.assertEqual(refs, ["/assets/input/a.png", "/assets/input/v.mp4", "/assets/input/x.wav"])

    def test_command_omits_default_cfg(self) -> None:
        found = {"video": (Path("C:/models"), Path("C:/models/ckpt.safetensors"), None)}
        req = {"model_id": "native/video", "type": "video", "prompt": "p",
               "params": {"aspect_ratio": "16:9", "steps": 20, "seed": 7,
                          "duration": 5, "cfg": 1.0},
               "refs": {}}
        with mock.patch.object(native_models, "discover", return_value=found), \
                mock.patch.object(native_runner, "_media", side_effect=lambda url, kind: url), \
                mock.patch("app.native_setup.executable", return_value=Path("C:/tela/bin/tela.exe")):
            args = native_runner._command(req, Path("C:/tmp/out.mp4"))
        self.assertNotIn("--cfg", args)
        self.assertEqual(args[args.index("--frames") + 1], "120")


class TasksIntegrationTests(unittest.TestCase):
    def test_source_and_dispatch(self) -> None:
        self.assertEqual(tasks.source_of({"provider": "tela-studio"}), "native")
        fake_run = mock.Mock()
        with mock.patch.object(tasks, "tela_runner") as fake_mod:
            fake_mod.run = fake_run
            tasks._run("t1", {"provider": "tela-studio", "type": "video"})
        fake_run.assert_called_once()
        self.assertEqual(fake_run.call_args[0][0], "t1")


if __name__ == "__main__":
    unittest.main(verbosity=2)
