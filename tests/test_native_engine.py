"""独立引擎离线回归，全部写入测试自己的临时目录。"""
import os
import secrets
import httpx
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import config, gen_api, gen_catalog, native_models, native_runner, native_setup, routes_native, tasks


from app import native_profiles, native_remote, workflow_builtin


class NativeTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.root = root
        for name in ("HOME_ROOT", "DATA_DIR", "INPUT_DIR", "OUTPUT_DIR", "LOG_DIR"):
            self.enterContext(patch.object(config, name, root / name))
        self.enterContext(patch.object(tasks, "_persist", return_value=None))
        self.enterContext(patch.object(config, "GENERATION_ENABLED", True))
        self.enterContext(patch.object(config, "comfy_model_dirs", return_value=[]))
        self.enterContext(patch.object(native_setup, "gpu", return_value=("GPU", "cu134")))
        self.enterContext(patch.dict(os.environ, SIMPLE_NATIVE_BIN=sys.executable, SIMPLE_NATIVE_MODELS=""))
        for name in ("diffusion_models/seedvr2_3b", "vae/seedvr2", "diffusion_models/h3_ref2va_int8",
                     "vae/h3_video", "vae/h3_audio", "text_encoders/qwen_32b"):
            path = root / (name + ".safetensors")
            path.parent.mkdir(exist_ok=True)
            path.write_bytes(b"fixture")
        native_setup.save(True, str(root))
        gen_catalog.invalidate()
        self.addCleanup(gen_catalog.invalidate)

    def test_settings(self):
        app = FastAPI()
        app.include_router(routes_native.router)
        client = TestClient(app, client=("127.0.0.1", 5000))
        url = "/api/gen/native"
        self.assertTrue(client.get(url).json()["models"])
        self.assertEqual(TestClient(app).get(url).status_code, 403)
        self.assertEqual(client.post(url, json={"action": "install"}).status_code, 400)
        self.assertEqual(client.post(url, json={"enabled": True, "directories": "../"}).status_code, 400)
        self.assertEqual(client.post(url, json={"enabled": False, "directories": ""}).json()["models"], [])
        self.assertFalse(gen_catalog.models(provider="native"))

    def test_bad_download(self):
        with patch.object(native_setup.httpx, "stream") as stream:
            stream.return_value.__enter__.return_value.iter_bytes.return_value = [b"invalid"]
            native_setup._install("cu134")
            self.assertFalse(native_setup.target().exists())
            self.assertIn("校验失败", native_setup.status()["message"])

    def test_contract(self):
        for bad in ({"steps": "--debug"}, {"seed": 2**32}, {"aspect_ratio": "bad"}, {"args": []}):
            with self.assertRaises(ValueError):
                native_models.build("native/image", {"prompt": "tea", "params": bad})
        with self.assertRaises(ValueError):
            native_models.build("native/seedvr2_3b/video", {"refs": {"images": ["x"]}})
        with self.assertRaises(ValueError):
            native_runner._media("/assets/input/../x.png", "image")

    def test_task(self):
        config.INPUT_DIR.mkdir()
        Image.new("RGB", (32, 32)).save(config.INPUT_DIR / "source.png")
        def execute(args, folder, cancelled):
            self.assertTrue(args[args.index("--upscaler") + 1].find(":x2:vae=") > 0)
            Image.new("RGB", (64, 64)).save(args[args.index("-o") + 1])
        with patch.object(native_runner, "_execute", execute), patch("app.comfy.submit") as submit:
            response = gen_api.submit({"model_id": "native/seedvr2_3b/image",
                                       "refs": {"images": ["/assets/input/source.png"]}})
            for _ in range(100):
                task = tasks.get(response["task_id"])
                if task["status"] in tasks.TERMINAL:
                    break
                time.sleep(.03)
            self.assertEqual(task["status"], "succeeded", task["error"])
            self.assertTrue(task["result"]["images"][0].startswith("/assets/output/"))
            submit.assert_not_called()

    def test_profiles(self):
        keys = {a["id"].removeprefix("builtin/") for a in workflow_builtin.doc()["apps"]}
        self.assertEqual(keys, set(native_profiles.ROUTES))
        self.assertTrue(all(k.startswith("/") or k in native_models.supported()
                            for k, _ in native_profiles.ROUTES.values()))
        with self.assertRaises(ValueError):
            native_models.build("native/sync", {"prompt": "p"})
        with patch.object(native_runner, "_media", side_effect=lambda url, _: url):
            req = native_models.build("native/sync-extend", {
                "prompt": "p", "refs": {"audios": ["voice.wav"], "videos": ["scene.mp4"]}})
            args = native_runner._command(req, self.root / "result.mp4")
            self.assertEqual(args[args.index("--audio") + 1], "voice.wav")
            self.assertIn("scene.mp4:no-audio", args)
            self.assertNotIn("--ref", args)
        config.INPUT_DIR.mkdir(exist_ok=True)
        Image.new("RGB", (64, 64)).save(config.INPUT_DIR / "in.png")
        req = native_models.build("native/expand", {"prompt": "p", "refs": {"images": ["in.png"]}})
        args = native_runner._command(req, self.root / "out.png")
        self.assertIn("--canvas", args)
        with Image.open(args[args.index("--mask") + 1]) as mask:
            self.assertEqual(mask.getpixel((0, 0)), 255)
            self.assertEqual(mask.getpixel((384, 384)), 0)

    def test_audio(self):
        with patch.object(native_models.procutil, "ffmpeg_available", return_value=True):
            req = native_models.build("native/audio", {"prompt": "rain", "params": {"duration": 3}})
            args = native_runner._command(req, self.root / "render.mp4")
            self.assertEqual(req["type"], "audio")
            self.assertEqual(args[args.index("--frames") + 1], "72")
            self.assertIn("generate", args)

    def test_remote(self):
        for base in ("http://example.org", "https://x@y", "https://x/?key=a", "file:///a"):
            with self.assertRaises(ValueError):
                native_remote.address(base)
        secret = secrets.token_hex(20)
        def peer(request):
            self.assertEqual(request.headers["x-api-key"], secret)
            return httpx.Response(200, json={"protocol": native_remote.PROTOCOL, "keys": ["audio", "bad"]})
        def client(base, token):
            return httpx.Client(base_url=base, headers={"X-API-Key": token}, transport=httpx.MockTransport(peer))
        with patch.object(native_remote, "_client", client):
            native_remote.configure("https://worker.example", secret, native_models.supported())
            self.assertNotIn(secret, native_remote.path().read_text())
            native_setup.save(False, "")
            rows = native_models.rows()
            self.assertEqual(len(rows), 1)
            mid = rows[0]["id"]
            self.assertEqual(native_models.build(mid, {"prompt": "p"})["type"], "audio")
            native_remote.configure("https://other.example", secret, native_models.supported())
            with self.assertRaises(ValueError):
                native_models.build(mid, {"prompt": "p"})
            native_remote.configure("", "", [])
            self.assertFalse(native_models.rows())

    def test_cancel(self):
        with patch.object(native_runner.procutil, "spawn_detached") as spawn:
            spawn.return_value.poll.return_value = None
            native_runner._execute([], self.root, lambda: True)
            spawn.return_value.kill.assert_called_once()


if __name__ == "__main__":
    unittest.main()
