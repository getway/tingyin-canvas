# -*- coding: utf-8 -*-
"""参考图上传达与错误映射（`app_exec.upload_target` / `gen_api.submit` / 路由状态码）。

背景（2026-11-21 实测）：本机 ComfyUI 在 8188，而插件默认地址写着早已关掉的 8189。
文生图不带参考图，照样出片；一编辑就 500 —— 因为参考图在**提交之前**要传进
ComfyUI 的 input 目录，那一步用了插件默认地址，打到了空端口。

三件事必须钉住：
1. 上传目标要跟「本次任务的候选执行端」对齐，不是插件默认地址；
2. 绑定只在组装请求期间有效，组装完要复原，别污染任务线程；
3. 连不上是执行端不可用（502 + 带地址的人话），不是请求写错（400），更不能是 500。
"""
from __future__ import annotations

import base64
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

if not os.environ.get("SIMPLE_HOME"):
    os.environ["SIMPLE_HOME"] = tempfile.mkdtemp(prefix="libtvs-upload-")

from app import app_exec, comfy, config, exec_pool, gen_api, routes_gen  # noqa: E402
from tests import fixtures_catalog  # noqa: E402

PID = "builtin.comfyui"
LIVE = "http://127.0.0.1:8188"
# 1×1 透明 PNG：够 media 认出是图片，不用随仓库放素材
PNG_1PX = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")


def _seed_pool() -> None:
    exec_pool.save(PID, {
        "enabled": True,
        "endpoints": [
            {"id": "ep-local", "url": LIVE, "label": "本机", "enabled": True,
             "weight": 1, "concurrency": 1},
            {"id": "ep-off", "url": "http://127.0.0.1:9999", "label": "停用的",
             "enabled": False, "weight": 1, "concurrency": 1},
        ],
    })


class UploadTargetTests(unittest.TestCase):
    """上传目标 = 候选执行端的第一个可用端点。"""

    def setUp(self) -> None:
        _seed_pool()

    def test_picks_first_enabled_endpoint(self) -> None:
        with mock.patch.object(app_exec, "resolve_run", return_value=[PID + ":ep-local"]):
            target = app_exec.upload_target({"id": "custom/fx-image"})
        self.assertIsInstance(target, dict)
        self.assertEqual(target["base"], LIVE)
        self.assertEqual(target["endpoint_id"], "ep-local")

    def test_skips_disabled_endpoint(self) -> None:
        with mock.patch.object(app_exec, "resolve_run",
                               return_value=[PID + ":ep-off"]):
            self.assertIsNone(app_exec.upload_target({"id": "custom/fx-image"}))

    def test_unknown_endpoint_gives_none(self) -> None:
        with mock.patch.object(app_exec, "resolve_run",
                               return_value=[PID + ":does-not-exist"]):
            self.assertIsNone(app_exec.upload_target({"id": "custom/fx-image"}))

    def test_no_candidate_gives_none(self) -> None:
        with mock.patch.object(app_exec, "resolve_run", return_value=[]):
            self.assertIsNone(app_exec.upload_target({"id": "custom/fx-image"}))


class UploadScopeTests(unittest.TestCase):
    """带参考图提交：上传发生在绑定的执行端上，组装完复原。"""

    @classmethod
    def setUpClass(cls) -> None:
        fixtures_catalog.bootstrap()
        config.INPUT_DIR.mkdir(parents=True, exist_ok=True)
        cls.probe = config.INPUT_DIR / "probe-upload.png"
        cls.probe.write_bytes(PNG_1PX)

    def test_upload_runs_inside_bound_target(self) -> None:
        seen: list[list[str]] = []

        def fake_upload(name: str, path, content_type: str = "") -> str:
            seen.append([t.get("base") for t in comfy.current_targets()])
            return name

        with mock.patch.object(app_exec, "upload_targets", return_value=[{"base": LIVE}]), \
                mock.patch.object(comfy, "upload_path", side_effect=fake_upload), \
                mock.patch.object(gen_api.tasks, "submit",
                                  return_value={"task_id": "task_x", "status": "queued"}):
            gen_api.submit({"model_id": fixtures_catalog.FX_EDIT,
                            "refs": {"images": ["/assets/input/probe-upload.png"]},
                            "params": {}})

        self.assertTrue(seen, "参考图没有上传：refs 没走到 upload_path")
        self.assertEqual(seen[0], [LIVE])
        self.assertEqual(comfy.current_targets(), [], "组装完没复原，绑定泄漏到调用线程")

    def test_without_target_falls_back_to_default(self) -> None:
        """没有候选端点时不许抛错，回落原行为（默认渠道地址）。"""
        seen: list[str] = []

        def fake_upload(name: str, path, content_type: str = "") -> str:
            seen.append("bound" if comfy.current_targets() else "default")
            return name

        with mock.patch.object(app_exec, "upload_targets", return_value=[]), \
                mock.patch.object(comfy, "upload_path", side_effect=fake_upload), \
                mock.patch.object(gen_api.tasks, "submit",
                                  return_value={"task_id": "task_y", "status": "queued"}):
            gen_api.submit({"model_id": fixtures_catalog.FX_EDIT,
                            "refs": {"images": ["/assets/input/probe-upload.png"]},
                            "params": {}})
        self.assertEqual(seen, ["default"])


class UploadTargetsTests(unittest.TestCase):
    """候选执行端**全部**要拿到素材：只传第一台时，池子派到第二台就没图。"""

    def setUp(self) -> None:
        exec_pool.save(PID, {
            "enabled": True,
            "endpoints": [
                {"id": "ep-a", "url": "http://127.0.0.1:8188", "enabled": True,
                 "weight": 1, "concurrency": 1},
                {"id": "ep-b", "url": "http://127.0.0.1:8189", "enabled": True,
                 "weight": 1, "concurrency": 1},
                {"id": "ep-off", "url": "http://127.0.0.1:9999", "enabled": False,
                 "weight": 1, "concurrency": 1},
            ],
        })

    def test_collects_every_enabled_endpoint(self) -> None:
        with mock.patch.object(app_exec, "resolve_run",
                               return_value=[PID + ":ep-a", PID + ":ep-b", PID + ":ep-off"]):
            targets = app_exec.upload_targets({"id": "custom/fx-image"})
        self.assertEqual([t["base"] for t in targets],
                         ["http://127.0.0.1:8188", "http://127.0.0.1:8189"])

    def test_same_base_twice_uploads_once(self) -> None:
        """两个端点指向同一台（尾斜杠不同）时按同一台算，不能传两遍。

        执行池保存时会拒绝完全相同的地址，但注册表可能是手改的 JSON，
        所以分发前还要自己去一次重。
        """
        cleaned = comfy._clean_targets([
            {"base": "http://127.0.0.1:8188"},
            {"base": "http://127.0.0.1:8188/"},
            {"base": ""},
            "not-a-dict",
        ])
        self.assertEqual([t["base"] for t in cleaned], ["http://127.0.0.1:8188"])


class MultiUploadTests(unittest.TestCase):
    """分发语义：每台都传；一台失败不连坐；全失败才抛。"""

    def _run(self, targets: list[dict], fail: set[str] | None = None) -> list[str]:
        hit: list[str] = []
        fail = fail or set()

        def fake_once(name, source, content_type, target, timeout):
            base = (target or {}).get("base") or "default"
            if base in fail:
                raise comfy.ComfyError(f"上传到 ComfyUI（{base}）失败：连接被拒绝")
            hit.append(base)
            return name

        with mock.patch.object(comfy, "_upload_once", side_effect=fake_once), \
                comfy.upload_multi_scope(targets):
            self.assertEqual(comfy.upload("ref.png", b"x", "image/png"), "ref.png")
        return hit

    def test_uploads_to_every_target(self) -> None:
        hit = self._run([{"base": "http://a"}, {"base": "http://b"}])
        self.assertEqual(hit, ["http://a", "http://b"])

    def test_one_dead_target_does_not_fail_the_batch(self) -> None:
        hit = self._run([{"base": "http://a"}, {"base": "http://b"}], fail={"http://a"})
        self.assertEqual(hit, ["http://b"])

    def test_all_dead_reports_every_address(self) -> None:
        with mock.patch.object(comfy, "_upload_once",
                               side_effect=comfy.ComfyError("连不上")), \
                comfy.upload_multi_scope([{"base": "http://a"}, {"base": "http://b"}]):
            with self.assertRaises(comfy.ComfyError):
                comfy.upload("ref.png", b"x", "image/png")


class ClientRedirectTests(unittest.TestCase):
    """远程反代常回 3xx；跟随它会把 POST 降级成 GET，图静默丢掉。

    所以客户端**不跟随**，上传自己识别 3xx 并让人去改执行端地址。
    """

    def test_client_does_not_follow_redirects(self) -> None:
        with comfy.target_scope({"base": "http://127.0.0.1:8188"}):
            client = comfy._client(5)
        self.addCleanup(client.close)
        self.assertFalse(client.follow_redirects)

    def test_upload_reports_redirect_instead_of_losing_body(self) -> None:
        class _Resp:
            status_code = 302
            headers = {"location": "https://remote.example/upload/image"}

            def json(self):
                return {}

        class _Client:
            base_url = "http://remote.example"

            def post(self, *args, **kwargs):
                return _Resp()

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

        with mock.patch.object(comfy, "_client", return_value=_Client()):
            with self.assertRaises(comfy.ComfyError) as ctx:
                comfy.upload("ref.png", b"x", "image/png")
        message = str(ctx.exception)
        self.assertIn("被重定向", message)
        self.assertIn("https://remote.example/upload/image", message)




class ErrorMappingTests(unittest.TestCase):
    """路由状态码：参数错 400，执行端连不上 502。"""

    def test_comfy_error_is_502(self) -> None:
        from fastapi import HTTPException

        boom = comfy.ComfyError("上传到 ComfyUI（http://127.0.0.1:8189）失败：连接被拒绝")
        with mock.patch.object(gen_api, "submit", side_effect=boom):
            with self.assertRaises(HTTPException) as ctx:
                routes_gen.gen_submit({})
        self.assertEqual(ctx.exception.status_code, 502)
        self.assertIn("8189", ctx.exception.detail)

    def test_gen_error_still_400(self) -> None:
        from fastapi import HTTPException

        with mock.patch.object(gen_api, "submit",
                               side_effect=gen_api.GenError("缺少 model_id")):
            with self.assertRaises(HTTPException) as ctx:
                routes_gen.gen_submit({})
        self.assertEqual(ctx.exception.status_code, 400)


class UploadMessageTests(unittest.TestCase):
    """连不上时错误里要有地址，否则换过端口根本判断不出打到了哪台。"""

    def test_message_names_the_host(self) -> None:
        with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as handle:
            handle.write(PNG_1PX)
            path = Path(handle.name)
        self.addCleanup(path.unlink, missing_ok=True)
        with comfy.target_scope({"base": "http://127.0.0.1:1"}):
            with self.assertRaises(comfy.ComfyError) as ctx:
                comfy.upload_path("probe.png", path, "image/png")
        self.assertIn("127.0.0.1:1", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
