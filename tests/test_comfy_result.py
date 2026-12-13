# -*- coding: utf-8 -*-
"""ComfyUI 结果判定与更新检查的用例。

这两个模块的共同点：判错的后果都是「用户看不出发生了什么」——
  - 任务实际失败了却显示 running（一直转圈）；
  - 没查成更新却显示「已是最新版本」（以为自己用着新版）。
所以这里不测「跑通一次生成」，只钉判据：每种状态各来一条，边界各来一条。

运行：
  python tests/test_comfy_result.py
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
    _TEMP_ROOT = Path(tempfile.mkdtemp(prefix="comfy_result_test_"))
    os.environ["SIMPLE_HOME"] = ""
    os.environ["SIMPLE_DATA_DIR"] = str(_TEMP_ROOT / "data")
    os.environ["SIMPLE_CANVAS_DIR"] = str(_TEMP_ROOT / "data" / "canvases")
    os.environ["SIMPLE_ASSET_DIR"] = str(_TEMP_ROOT / "assets")
    os.environ["SIMPLE_LOG_DIR"] = str(_TEMP_ROOT / "logs")

from app import comfy_result, config, update_check  # noqa: E402


def _entry(status: dict, outputs: dict | None = None) -> dict:
    row = {"outputs": outputs if outputs is not None else {}}
    if status:
        row["status"] = status
    return row


def _images(name: str = "a.png") -> dict:
    return {"1": {"images": [{"filename": name, "subfolder": "", "type": "output"}]}}


class JudgeTests(unittest.TestCase):
    def test_missing_entry_is_pending(self):
        self.assertEqual(comfy_result.judge(None)["state"], comfy_result.PENDING)
        self.assertEqual(comfy_result.judge({})["state"], comfy_result.PENDING)

    def test_completed_false_stays_pending_even_with_outputs(self):
        """多节点工作流跑到一半就会写前面的输出，这时绝不能当成品交付。"""
        row = _entry({"completed": False, "status_str": "success"}, _images())
        self.assertEqual(comfy_result.judge(row)["state"], comfy_result.PENDING)

    def test_completed_true_with_file_is_success(self):
        row = _entry({"completed": True, "status_str": "success"}, _images())
        self.assertEqual(comfy_result.judge(row)["state"], comfy_result.SUCCEEDED)

    def test_completed_true_without_file_is_unavailable_not_pending(self):
        """明确跑完但没文件输出：不能返回 pending（会永远转圈），也不能说成执行失败。"""
        row = _entry({"completed": True, "status_str": "success"}, {})
        verdict = comfy_result.judge(row)
        self.assertEqual(verdict["state"], comfy_result.UNAVAILABLE)
        self.assertIn("文件输出", verdict["reason"])

    def test_error_wins_over_partial_outputs(self):
        """失败任务也可能留下半截输出，先判失败才不会把它当成功交付。"""
        row = _entry({"completed": True, "status_str": "error",
                      "messages": [["execution_error",
                                    {"exception_message": "CUDA out of memory"}]]},
                     _images("partial.png"))
        verdict = comfy_result.judge(row)
        self.assertEqual(verdict["state"], comfy_result.FAILED)
        self.assertIn("CUDA out of memory", verdict["reason"])

    def test_cancelled(self):
        row = _entry({"status_str": "cancelled"})
        self.assertEqual(comfy_result.judge(row)["state"], comfy_result.CANCELLED)

    def test_old_server_without_status_falls_back_to_outputs(self):
        """老版本 ComfyUI 不写 status：有输出就算完成，没有就继续等。"""
        self.assertEqual(comfy_result.judge(_entry({}, _images()))["state"],
                         comfy_result.SUCCEEDED)
        self.assertEqual(comfy_result.judge(_entry({}, {}))["state"],
                         comfy_result.PENDING)

    def test_text_outputs_do_not_count_as_files(self):
        """纯文本输出（字幕 / 转写）不是文件，不该让任务看起来有产物。"""
        row = _entry({"completed": True, "status_str": "success"},
                     {"9": {"text": ["一段字幕"]}})
        self.assertEqual(comfy_result.judge(row)["state"], comfy_result.UNAVAILABLE)


class FailureReasonTests(unittest.TestCase):
    def test_picks_exception_message_from_tail(self):
        status = {"messages": [
            ["execution_start", {"prompt_id": "x"}],
            ["execution_error", {"exception_message": "OOM"}],
        ]}
        self.assertIn("OOM", comfy_result.failure_reason(status))

    def test_prefers_last_error_over_first(self):
        status = {"messages": [
            ["execution_error", {"message": "第一条旧错误"}],
            ["execution_error", {"exception_message": "最后一条才是真的"}],
        ]}
        self.assertIn("最后一条才是真的", comfy_result.failure_reason(status))

    def test_dict_shaped_messages(self):
        status = {"messages": {"event": "execution_error", "data": {"error": "节点缺失"}}}
        self.assertIn("节点缺失", comfy_result.failure_reason(status))

    def test_no_reason_falls_back_to_prefix(self):
        text = comfy_result.failure_reason({})
        self.assertEqual(text, "ComfyUI 执行出错")
        self.assertNotIn("{", text)  # 不能把 Python 字典 repr 甩给用户


class CleanFileTests(unittest.TestCase):
    def test_rejects_traversal_and_absolute(self):
        for bad in ("../../etc/passwd", "../a.png", "dir/../../a.png",
                    "/etc/passwd", "C:\\Windows\\x.png", "//server/share/a.png"):
            self.assertIsNone(comfy_result.clean_file({"filename": bad}), bad)

    def test_rejects_empty_and_control_chars(self):
        self.assertIsNone(comfy_result.clean_file({"filename": ""}))
        self.assertIsNone(comfy_result.clean_file({"filename": "a\x00b.png"}))
        self.assertIsNone(comfy_result.clean_file({"filename": "a\nb.png"}))
        self.assertIsNone(comfy_result.clean_file({"filename": "x" * 600}))
        self.assertIsNone(comfy_result.clean_file("not a dict"))

    def test_splits_subdir_written_into_filename(self):
        """自定义节点把目录写进 filename、subfolder 留空（ComfyUI_frontend#12437）。"""
        clean = comfy_result.clean_file({"filename": "sub/dir/a.png"})
        self.assertEqual(clean["filename"], "a.png")
        self.assertEqual(clean["subfolder"], "sub/dir")

    def test_explicit_subfolder_wins(self):
        clean = comfy_result.clean_file({"filename": "a.png", "subfolder": "keep"})
        self.assertEqual(clean["subfolder"], "keep")

    def test_backslashes_normalized(self):
        clean = comfy_result.clean_file({"filename": "sub\\a.png"})
        self.assertEqual((clean["subfolder"], clean["filename"]), ("sub", "a.png"))

    def test_unknown_type_falls_back_to_output(self):
        self.assertEqual(comfy_result.clean_file({"filename": "a.png", "type": "weird"})["type"],
                         "output")
        self.assertEqual(comfy_result.clean_file({"filename": "a.png", "type": "tmp"})["type"],
                         "output")

    def test_has_deliverable(self):
        self.assertFalse(comfy_result.has_deliverable({"images": [], "items": []}))
        self.assertTrue(comfy_result.has_deliverable({"images": ["/x.png"]}))


class VersionCompareTests(unittest.TestCase):
    def test_numeric_not_lexical(self):
        self.assertEqual(update_check.compare("1.10.0", "1.9.0"), 1)
        self.assertEqual(update_check.compare("0.1.0", "0.10.0"), -1)

    def test_v_prefix_and_padding(self):
        self.assertEqual(update_check.compare("v1.2", "1.2.0"), 0)
        self.assertEqual(update_check.compare("V2.0.0", "1.99.99"), 1)

    def test_prerelease_is_lower(self):
        self.assertEqual(update_check.compare("1.0.0-beta", "1.0.0"), -1)
        self.assertEqual(update_check.compare("1.0.0", "1.0.0-beta"), 1)

    def test_unparseable_is_equal(self):
        self.assertEqual(update_check.compare("", "1.0"), 0)
        self.assertEqual(update_check.compare("nightly", "1.0"), 0)


class UpdateStatusTests(unittest.TestCase):
    def setUp(self):
        update_check.reset()
        self._saved = (config.UPDATE_CHECK, config.UPDATE_URL, config.UPDATE_TTL)
        config.UPDATE_CHECK = True
        config.UPDATE_URL = "https://example.invalid/latest.json"
        config.UPDATE_TTL = 3600

    def tearDown(self):
        config.UPDATE_CHECK, config.UPDATE_URL, config.UPDATE_TTL = self._saved
        update_check.reset()

    def test_newer_release_reports_available(self):
        with mock.patch.object(update_check, "_fetch",
                               return_value=(update_check.OK,
                                             {"tag_name": "v9.9.9", "body": "改了很多"})):
            data = update_check.status()
        self.assertTrue(data["available"])
        self.assertEqual(data["latest"], "v9.9.9")
        self.assertIn("新版本", data["message"])

    def test_same_version_is_latest(self):
        with mock.patch.object(update_check, "_fetch",
                               return_value=(update_check.OK,
                                             {"tag_name": config_url_version()})):
            data = update_check.status()
        self.assertFalse(data["available"])
        self.assertIn("已是最新", data["message"])

    def test_unreachable_never_claims_up_to_date(self):
        """网络不通时说「已是最新」等于骗人，必须说没查成。"""
        with mock.patch.object(update_check, "_fetch",
                               return_value=(update_check.UNREACHABLE, "连不上更新服务")):
            data = update_check.status()
        self.assertFalse(data["available"])
        self.assertNotIn("已是最新", data["message"])
        self.assertEqual(data["state"], update_check.UNREACHABLE)

    def test_no_release_is_normal_state(self):
        with mock.patch.object(update_check, "_fetch",
                               return_value=(update_check.NO_RELEASE, "还没有发布过版本")):
            data = update_check.status()
        self.assertEqual(data["state"], update_check.NO_RELEASE)
        self.assertFalse(data["available"])

    def test_missing_version_field_is_error(self):
        with mock.patch.object(update_check, "_fetch",
                               return_value=(update_check.OK, {"body": "没有版本号"})):
            data = update_check.status()
        self.assertEqual(data["state"], update_check.ERROR)

    def test_cache_avoids_second_request(self):
        calls = []

        def fake(url, timeout):
            calls.append(1)
            return update_check.OK, {"tag_name": "v9.9.9"}

        with mock.patch.object(update_check, "_fetch", side_effect=fake):
            update_check.status()
            update_check.status()
            self.assertEqual(len(calls), 1)
            update_check.status(force=True)
            self.assertEqual(len(calls), 2)

    def test_disabled_returns_disabled(self):
        config.UPDATE_CHECK = False
        data = update_check.status()
        self.assertEqual(data["state"], "disabled")
        self.assertFalse(data["available"])

    def test_local_version_ahead_is_not_advertised(self):
        """本地版本比线上新（开发中）时不能提示更新，也不能说已是最新。"""
        with mock.patch.object(update_check, "_fetch",
                               return_value=(update_check.OK, {"tag_name": "0.0.1"})):
            data = update_check.status()
        self.assertFalse(data["available"])
        self.assertIn("高于线上", data["message"])

    def test_url_only_http_schemes_accepted(self):
        info = update_check.normalize({"version": "1.0.0", "url": "javascript:alert(1)"})
        self.assertEqual(info["url"], "")


def config_url_version() -> str:
    from app import __version__
    return f"v{__version__}"


class _FakeResponse:
    def __init__(self, status_code=200, payload=None):
        self.status_code = status_code
        self._payload = payload if payload is not None else {}
        self.headers = {}

    def json(self):
        return self._payload

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")


class _FakeClient:
    """记录请求的假 httpx.Client；只实现本模块用到的那几个方法。"""

    def __init__(self, sink, response=None):
        self.sink = sink
        self.response = response or _FakeResponse()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def post(self, path, json=None):
        self.sink.append(("POST", path, json))
        return self.response

    def get(self, path, params=None):
        self.sink.append(("GET", path, params))
        return self.response


class FreeMemoryTests(unittest.TestCase):
    """显存释放的默认值必须是最温和的那个。

    这条不是风格问题：清缓存不可逆，默认 True 时任何一次误调用（自动化脚本、
    冒烟测试、前端手滑）都会让用户下一次生成白白重载几分钟。
    """

    def setUp(self):
        from app import comfy
        self.comfy = comfy
        self.sink: list = []
        self._queue = mock.patch.object(comfy, "queue_snapshot", return_value={})
        self._queue.start()

    def tearDown(self):
        self._queue.stop()

    def _patch_client(self, response=None):
        return mock.patch.object(
            self.comfy, "_client",
            lambda *a, **k: _FakeClient(self.sink, response))

    def test_default_does_not_clear_cache(self):
        with self._patch_client():
            result = self.comfy.free_memory()
        self.assertTrue(result["ok"])
        body = [row for row in self.sink if row[0] == "POST"][0][2]
        self.assertTrue(body["unload_models"])
        self.assertFalse(body["free_memory"], "默认不能清执行缓存")

    def test_explicit_free_clears_cache(self):
        with self._patch_client():
            self.comfy.free_memory(free_cache=True)
        body = [row for row in self.sink if row[0] == "POST"][0][2]
        self.assertTrue(body["free_memory"])

    def test_busy_queue_skips_without_request(self):
        with mock.patch.object(self.comfy, "queue_snapshot",
                               return_value={"queue_running": [[1, "p1"]],
                                             "queue_pending": [[2, "p2"]]}):
            result = self.comfy.free_memory()
        self.assertTrue(result["skipped"])
        self.assertFalse(result["ok"])
        self.assertEqual(result["queue"], 2)
        self.assertEqual(self.sink, [], "队列不空时不该发出 /free 请求")

    def test_transport_failure_reports_reason(self):
        boom = mock.Mock(side_effect=OSError("connection refused"))
        with mock.patch.object(self.comfy, "_client", boom):
            result = self.comfy.free_memory()
        self.assertFalse(result["ok"])
        self.assertTrue(result["reason"], "失败必须给出原因，不能静默")


class ObjectInfoClassTests(unittest.TestCase):
    def setUp(self):
        from app import comfy
        self.comfy = comfy
        comfy._CLASS_CACHE.clear()

    def test_404_is_reported_as_missing_node(self):
        sink: list = []
        with mock.patch.object(self.comfy, "_client",
                               lambda *a, **k: _FakeClient(sink, _FakeResponse(404))):
            with self.assertRaises(self.comfy.ComfyError) as ctx:
                self.comfy.object_info_class("NoSuchNode")
        self.assertIn("NoSuchNode", str(ctx.exception))

    def test_result_is_cached_for_second_call(self):
        sink: list = []
        payload = {"KSampler": {"input": {}}}
        with mock.patch.object(self.comfy, "_client",
                               lambda *a, **k: _FakeClient(sink, _FakeResponse(200, payload))):
            self.comfy.object_info_class("KSampler")
            self.comfy.object_info_class("KSampler")
        self.assertEqual(len(sink), 1, "第二次应命中 30 秒缓存")


class VramTests(unittest.TestCase):
    """显存读数：多端点池下必须能读每一台，且读不到不许炸掉页面。"""

    def setUp(self):
        from app import comfy
        self.comfy = comfy
        self.comfy.clear_target()

    def tearDown(self):
        self.comfy.clear_target()

    def test_parses_first_device(self):
        payload = {"devices": [{"name": "cuda:0", "vram_total": 17163091968,
                                "vram_free": 16106127360}]}
        sink: list = []
        with mock.patch.object(self.comfy, "_client",
                               lambda *a, **k: _FakeClient(sink, _FakeResponse(200, payload))):
            out = self.comfy.vram()
        self.assertTrue(out["ok"])
        self.assertEqual(out["device"], "cuda:0")
        self.assertEqual(out["total_mb"], round(17163091968 / 1048576))
        self.assertEqual(out["used_mb"], out["total_mb"] - out["free_mb"])

    def test_missing_devices_is_not_an_error(self):
        """云端镜像 / 某些版本会省掉 devices，缺字段给 0 就够了，不必抛错。"""
        sink: list = []
        with mock.patch.object(self.comfy, "_client",
                               lambda *a, **k: _FakeClient(sink, _FakeResponse(200, {}))):
            out = self.comfy.vram()
        self.assertTrue(out["ok"])
        self.assertEqual(out["total_mb"], 0)

    def test_unreachable_reports_reason(self):
        boom = mock.Mock(side_effect=OSError("connection refused"))
        with mock.patch.object(self.comfy, "_client", boom):
            out = self.comfy.vram()
        self.assertFalse(out["ok"])
        self.assertIn("connection refused", out["reason"])


class TargetScopeTests(unittest.TestCase):
    """手动运维动作要能点名某台机器。多端点池下「以为在 A 机、其实打了 B 机」
    的后果是用户看着 A 机显存没降，反复点，而 B 机模型被反复卸载。"""

    def setUp(self):
        from app import comfy
        self.comfy = comfy
        self.comfy.clear_target()

    def tearDown(self):
        self.comfy.clear_target()

    def _recording_client(self, seen):
        def fake(timeout=None, channel="", target=None):
            seen.append(self.comfy.current_target())
            return _FakeClient([], _FakeResponse(200, {}))
        return fake

    def test_scope_binds_then_restores(self):
        seen: list = []
        with mock.patch.object(self.comfy, "_client", self._recording_client(seen)):
            with self.comfy.target_scope({"base": "http://a.example"}):
                self.comfy.vram()
        self.assertEqual([t["base"] for t in seen], ["http://a.example"])
        self.assertIsNone(self.comfy.current_target(), "退出后必须还原，不能漏给下一个请求")

    def test_explicit_target_beats_thread_binding(self):
        """用户点名 A 机时，不能因为线程里恰好绑着 B 机就改打 B 机。"""
        seen: list = []
        with mock.patch.object(self.comfy, "_client", self._recording_client(seen)):
            self.comfy.bind_target({"base": "http://thread.example"})
            with self.comfy.target_scope({"base": "http://user.example"}):
                self.comfy.vram()
            self.assertEqual(self.comfy.current_target()["base"], "http://thread.example")
        self.assertEqual([t["base"] for t in seen], ["http://user.example"])

    def test_empty_target_is_transparent(self):
        seen: list = []
        with mock.patch.object(self.comfy, "_client", self._recording_client(seen)):
            with self.comfy.target_scope(None):
                self.comfy.vram()
        self.assertEqual(seen, [None])

    def test_free_reports_before_and_after(self):
        sink: list = []
        payload = {"devices": [{"name": "cuda:0", "vram_total": 1048576 * 100,
                                "vram_free": 1048576 * 20}]}
        with mock.patch.object(self.comfy, "queue_snapshot", return_value={}):
            with mock.patch.object(
                    self.comfy, "_client",
                    lambda *a, **k: _FakeClient(sink, _FakeResponse(200, payload))):
                out = self.comfy.free_memory()
        self.assertTrue(out["ok"])
        self.assertTrue(out["before"]["ok"], "释放前该有一次读数")
        self.assertTrue(out["after"]["ok"], "释放后该有一次读数")

    def test_failed_free_has_no_after_reading(self):
        """释放失败时不能编一个「释放后」读数出来。"""
        boom = mock.Mock(side_effect=OSError("connection refused"))
        with mock.patch.object(self.comfy, "queue_snapshot", return_value={}):
            with mock.patch.object(self.comfy, "_client", boom):
                out = self.comfy.free_memory()
        self.assertFalse(out["ok"])
        self.assertEqual(out["after"], {})


class VramRouteTests(unittest.TestCase):
    """路由层的两条硬要求：节点认不出来就报错，绝不回落默认执行端。"""

    def setUp(self):
        from fastapi import HTTPException
        from app import routes_update
        self.routes = routes_update
        self.HTTPException = HTTPException

    def test_unknown_node_is_404(self):
        with self.assertRaises(self.HTTPException) as ctx:
            self.routes._node_target("no.such:ep-1")
        self.assertEqual(ctx.exception.status_code, 404)
        self.assertIn("节点", str(ctx.exception.detail))

    def test_empty_node_is_400(self):
        with self.assertRaises(self.HTTPException) as ctx:
            self.routes._node_target("   ")
        self.assertEqual(ctx.exception.status_code, 400)

    def test_bad_mode_is_400(self):
        with self.assertRaises(self.HTTPException) as ctx:
            self.routes.free_comfy_memory({"mode": "nuke"})
        self.assertEqual(ctx.exception.status_code, 400)

    def test_valid_node_resolves_to_that_base(self):
        from app import channels
        nodes = channels.available_nodes()
        if not nodes:
            self.skipTest("当前没有配置执行端")
        target = self.routes._node_target(nodes[0]["key"])
        self.assertEqual(target["base"], nodes[0]["url"])


class UpdateChannelTests(unittest.TestCase):
    """渠道闸：稳定版用户不该被推到开发包上，开发版用户可以走正式升级路径。"""

    DEV = {"version": "0.2.43-dev.1", "channel": "dev", "url": "https://x/y.exe"}

    def _payload(self, manifest: dict, current: str) -> dict:
        update_check.reset()
        with mock.patch.object(update_check, "_fetch",
                               return_value=(update_check.OK, dict(manifest))):
            return update_check._payload(current=current)

    def test_channel_from_version_string(self):
        self.assertEqual(update_check.channel_of("0.2.42"), "stable")
        self.assertEqual(update_check.channel_of("0.2.42-dev.11"), "dev")
        self.assertEqual(update_check.channel_of("v1.0-beta.2"), "beta")

    def test_stable_user_is_not_offered_dev_build(self):
        """这条最重要：不能把开发包推给普通用户，也不能因此说「已是最新」。"""
        data = self._payload(self.DEV, "0.2.41")
        self.assertFalse(data["available"])
        self.assertTrue(data["blocked_by_channel"])
        self.assertNotIn("已是最新", data["message"])

    def test_dev_user_sees_dev_build(self):
        data = self._payload(self.DEV, "0.2.42-dev.11")
        self.assertTrue(data["available"])
        self.assertFalse(data["blocked_by_channel"])

    def test_dev_user_may_move_to_stable(self):
        data = self._payload({"version": "0.2.43", "channel": "stable",
                              "url": "https://x/y.exe"}, "0.2.42-dev.11")
        self.assertTrue(data["available"])

    def test_dev_version_labelled_stable_is_still_blocked(self):
        """版本串比声明可信：老服务端会把 dev 包标成 stable，只认声明就推错人。"""
        data = self._payload({"version": "0.2.43-dev.1", "channel": "stable",
                              "url": "https://x/y.exe"}, "0.2.41")
        self.assertFalse(data["available"])
        self.assertTrue(data["blocked_by_channel"])

    def test_dev_client_asks_dev_channel(self):
        """服务端按 channel 过滤：开发版客户端必须把渠道带上，否则看不到 dev 包。"""
        base = "https://hub.test/v1/latest"
        self.assertEqual(update_check._with_channel(base, "dev"), base + "?channel=dev")
        self.assertEqual(update_check._with_channel(base + "?current=1", "beta"),
                         base + "?current=1&channel=beta")
        # 稳定版不带（老服务端不认这个参数）；人手写的 channel 不被覆盖
        self.assertEqual(update_check._with_channel(base, "stable"), base)
        self.assertEqual(update_check._with_channel(base + "?channel=dev", "beta"),
                         base + "?channel=dev")

    def test_manifest_without_channel_is_never_blocked(self):
        """老清单没有 channel 字段：拦了等于让老用户永远收不到更新。"""
        data = self._payload({"version": "9.9.9", "url": "https://x/y.exe"}, "0.2.41")
        self.assertTrue(data["available"])


class UpdatePackageTests(unittest.TestCase):
    """「包在哪」的归一：新老形状都读得出，网盘不能被当成能自动下载。"""

    def test_legacy_flat_shape(self):
        files = update_check.files_of({"url": "https://a/b.exe", "sha256": "A" * 64,
                                       "file": "b.exe", "size": 12})
        self.assertEqual(files[0]["name"], "b.exe")
        self.assertEqual(files[0]["sha256"], "a" * 64)
        self.assertEqual(files[0]["size"], 12)
        self.assertEqual(update_check.primary_direct(files), "https://a/b.exe")

    def test_netdisk_only_has_no_direct_url(self):
        files = update_check.files_of({"files": [{
            "name": "b.exe", "urls": [{"kind": "netdisk", "url": "https://pan/x",
                                       "passcode": "abcd"}]}]})
        self.assertEqual(update_check.primary_direct(files), "")
        self.assertEqual(update_check.any_url(files), "https://pan/x")
        self.assertEqual(files[0]["urls"][0]["passcode"], "abcd")

    def test_non_http_url_is_dropped(self):
        files = update_check.files_of({"files": [{
            "name": "b.exe", "urls": [{"url": "javascript:alert(1)"}]}]})
        self.assertEqual(files[0]["urls"], [])

    def test_netdisk_url_declared_as_direct_is_downgraded(self):
        """分享页给的是 HTML：标成直链也不能让后端去代下，否则报错报错在别处。"""
        files = update_check.files_of({"files": [
            {"name": "a.exe", "urls": [{"url": "https://pan.quark.cn/s/abc", "kind": "direct"}]},
            {"name": "b.exe", "urls": [{"url": "https://oneops.top/hub/files/b.exe"}]},
        ]})
        self.assertEqual(files[0]["urls"][0]["kind"], "netdisk")
        self.assertEqual(files[1]["urls"][0]["kind"], "direct")
        # 只有网盘时不能给出直链，代下入口必须为空
        self.assertEqual(update_check.primary_direct([files[0]]), "")

    def test_malformed_sha256_is_dropped(self):
        files = update_check.files_of({"files": [{"name": "b.exe", "sha256": "不是哈希"}]})
        self.assertEqual(files[0]["sha256"], "")

    def test_edition_puts_matching_package_first(self):
        """内部版 / 开源版同版本号、不同安装包：必须挑自己那一版。"""
        files = update_check.files_of({"files": [
            {"name": "open.exe", "edition": "open", "urls": [{"url": "https://x/open.exe"}]},
            {"name": "internal.exe", "edition": "internal", "urls": [{"url": "https://x/i.exe"}]},
            {"name": "any.exe", "urls": [{"url": "https://x/any.exe"}]},
        ]})
        with mock.patch("app.edition.mark", return_value={"kind": "open"}):
            ordered = update_check.order_by_edition(files)
        self.assertEqual(ordered[0]["name"], "open.exe")
        self.assertEqual(ordered[-1]["name"], "any.exe")
        with mock.patch("app.edition.mark", return_value={"kind": "internal"}):
            ordered = update_check.order_by_edition(files)
        self.assertEqual(ordered[0]["name"], "internal.exe")


class UpdateDownloadTests(unittest.TestCase):
    """取包这一段：文件名挡路径穿越，校验不上就不能留下一个「看起来能装」的包。"""

    def test_path_in_filename_is_rejected(self):
        from app import update_download
        for bad in ("../../evil.exe", "C:\\Windows\\evil.exe", "sub/evil.exe", "", ".hidden"):
            with self.assertRaises(ValueError, msg=bad):
                update_download._safe_name(bad)

    def test_normal_name_passes(self):
        from app import update_download
        self.assertEqual(update_download._safe_name("TingyinCanvas_0.2.42_x64-setup.exe"),
                         "TingyinCanvas_0.2.42_x64-setup.exe")

    def test_verify_file_matches_and_mismatches(self):
        import hashlib
        from app import update_download
        path = Path(tempfile.mkdtemp(prefix="upd_pkg_")) / "pkg.exe"
        path.write_bytes(b"installer-bytes")
        good = hashlib.sha256(b"installer-bytes").hexdigest()
        hit = update_download.verify_file(str(path), good)
        self.assertTrue(hit["ok"])
        self.assertTrue(hit["verified"])
        miss = update_download.verify_file(str(path), "0" * 64)
        self.assertFalse(miss["ok"])
        self.assertIn("不是同一份", miss["message"])

    def test_missing_file_is_reported_not_raised(self):
        from app import update_download
        missing = Path(tempfile.mkdtemp(prefix="upd_pkg_")) / "nope.exe"
        res = update_download.verify_file(str(missing), "0" * 64)
        self.assertFalse(res["ok"])
        self.assertIn("找不到", res["message"])

    def test_start_rejects_non_http_and_keeps_state_clean(self):
        """参数不合法时状态不能停在 running —— 否则之后每次下载都被自己挡住。"""
        from app import update_download
        before = update_download.status().get("state")
        with self.assertRaises(ValueError):
            update_download.start({"name": "a.exe", "url": "file:///C:/x.exe"})
        self.assertEqual(update_download.status().get("state"), before)


if __name__ == "__main__":
    unittest.main(verbosity=2)
