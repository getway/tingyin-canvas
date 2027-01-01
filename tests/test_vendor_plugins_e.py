# -*- coding: utf-8 -*-
"""任务E 回归：adopt 型号级协议 / 能力分类 / slug 撞名截断 / 未知厂商与
无 Key 拦截 / A2A ops 别名 / 新厂商预置插件（硅基/OpenRouter/Kimi/百炼/fal）。

运行：python -m unittest tests.test_vendor_plugins_e
"""
from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
if not os.environ.get("SIMPLE_DATA_DIR"):
    _TEMP = Path(tempfile.mkdtemp(prefix="vendor_e_test_"))
    os.environ["SIMPLE_HOME"] = ""
    os.environ["SIMPLE_DATA_DIR"] = str(_TEMP / "data")
    os.environ["SIMPLE_CANVAS_DIR"] = str(_TEMP / "data" / "canvases")
    os.environ["SIMPLE_ASSET_DIR"] = str(_TEMP / "assets")
    os.environ["SIMPLE_LOG_DIR"] = str(_TEMP / "logs")

from app import (bundled_plugins, capability, catalog_rank, config,  # noqa: E402
                 external_api, http_guard, model_protocol, provider_store,
                 vendor_catalog)
from app import routes_provider_wizard as wizard  # noqa: E402

FAKE_KEY = "sk-" + "demo-e-secret-123456"


def _wipe() -> None:
    for name in ("providers.json",):
        f = config.DATA_DIR / name
        if f.is_file():
            f.unlink()
    secrets = config.DATA_DIR / "secrets"
    if secrets.is_dir():
        shutil.rmtree(secrets, ignore_errors=True)


class Base(unittest.TestCase):
    def setUp(self) -> None:
        config.ensure_dirs()
        _wipe()
        bundled_plugins.seed()          # 随包插件种子安装（含新 5 家）
        # 合跑时前序用例可能停用过某家：种子安装只补不改，这里显式启用。
        from app import channel_plugins
        for rec in channel_plugins.read_registry().get("plugins") or []:
            pid = str(rec.get("id") or "")
            if pid.startswith("official.vendor-") and not rec.get("enabled"):
                channel_plugins.patch(pid, enabled=True, removed=False)
        vendor_catalog.reset_plugin_cache()
        model_protocol.reset_plugin_cache()
        from fastapi.testclient import TestClient
        from app.main import app
        self.client = TestClient(app, base_url="http://127.0.0.1")

    def tearDown(self) -> None:
        _wipe()

    def commit(self, vendor_id, models, base="http://127.0.0.1:18099", **kw):
        payload = {"vendor_id": vendor_id, "key": FAKE_KEY, "base": base,
                   "models": models, **kw}
        return self.client.post("/api/provider-wizard/commit", json=payload)

    def adopt(self, pid, names):
        provider_store.record_catalog(pid, names, source="remote")
        return self.client.post(f"/api/model-providers/{pid}/catalog/adopt",
                                json={"names": names, "apply": True})

    def path_of(self, model_id):
        row = provider_store.model_of(model_id) or {}
        return str(((row.get("protocol") or {}).get("submit") or {}).get("path") or "")


class AdoptProtocolTests(Base):
    """P0-1：采纳与首建同口径保留型号级协议。"""

    def test_zzai_seedance_adopt_keeps_videos_metadata(self):
        res = self.commit("zzai", [{"name": "seedance-2.0-mini-t2v",
                                    "capability": "video"}])
        self.assertEqual(res.status_code, 200, res.text)
        out = self.adopt("zzai", ["seedance-2.0-pro-t2v"])
        self.assertEqual(out.status_code, 200, out.text)
        self.assertEqual(self.path_of("zzai/seedance-2.0-pro-t2v"), "/v1/videos")

    def test_a2a_adopt_image_and_video_not_generic(self):
        res = self.commit("a2afans", [{"name": "A2A Img 2", "capability": "image"}],
                          base="http://127.0.0.1:18099/api/v1")
        self.assertEqual(res.status_code, 200, res.text)
        names = ["A2A Img 2.5-性价款", "MiniMax H3 V2"]
        # 目录里视频展示名以 preset 为准；取 preset 里一条视频名
        preset = vendor_catalog.get("a2afans") or {}
        video_names = [m["name"] for m in preset.get("models") or []
                       if m.get("capability") == "video"]
        self.assertTrue(video_names)
        names[1] = video_names[0]
        out = self.adopt("a2afans", names)
        self.assertEqual(out.status_code, 200, out.text)
        body = out.json()
        self.assertEqual(body["failed"], [], body)
        for item in body["plan"]:
            path = self.path_of(f"a2afans/{item['id']}")
            self.assertNotEqual(path, "/v1/generate", item)
            if item["capability"] == "video":
                self.assertIn("/video/", path, item)
            else:
                self.assertIn("/images/generations", path, item)

    def test_a2a_ops_survive_commit_and_adopt(self):
        """P1-6：slug 与展示名不一致时 ops 不丢。"""
        declared = vendor_catalog.declared_models("a2afans")
        hit = declared.get("a2a img 2") or {}
        ops = (hit.get("capabilities") or {}).get("ops") or []
        self.assertTrue(ops, f"declared 别名没合并: {list(declared)[:5]}")
        res = self.commit("a2afans", [{"name": "A2A Img 2", "capability": "image"}],
                          base="http://127.0.0.1:18099/api/v1")
        self.assertEqual(res.status_code, 200, res.text)
        row = provider_store.model_of("a2afans/a2a-img-2") or {}
        self.assertTrue((row.get("capabilities") or {}).get("ops"), row)

    def test_toapis_and_ark_ref_not_downgraded(self):
        preset = vendor_catalog.get("toapis") or {}
        ref = [m for m in preset.get("models") or []
               if str(m.get("protocol") or "").endswith("-ref")]
        self.assertTrue(ref, "toapis 预设应有 ref 型号")
        name = ref[0]["name"]
        res = self.commit("toapis", [{"name": "gpt-image-2", "capability": "image"}])
        self.assertEqual(res.status_code, 200, res.text)
        out = self.adopt("toapis", [name])
        self.assertEqual(out.json()["failed"], [], out.text)
        row = provider_store.models("toapis")[-1]
        # ref 契约与普通 video 同 path，差别在 body/refs 段：与首建同契约比对
        starter = model_protocol.starter_contract(
            "openai-compatible", name, {"base": "http://127.0.0.1:18099",
                                        "protocols": {"video": "toapis-video"}},
            capability="video", preset=ref[0]["protocol"])
        self.assertEqual(row["protocol"], starter["protocol"])


class CapabilityClassifyTests(Base):
    """P1-1/P1-2：modality + 型号名启发，entries 能力不空。"""

    def test_modality_parsed_from_catalog_meta(self):
        data = {"data": [
            {"id": "acme/paint-1", "architecture": {"modality": "text->image"}},
            {"id": "acme/movie-1", "architecture": {"modality": "text+image->video"}},
            {"id": "acme/talk-1", "output_modalities": ["audio"]},
            {"id": "acme/chat-1", "architecture": {"modality": "text+image->text"}},
        ]}
        meta = model_protocol.model_meta(data)
        rows = vendor_catalog.classify(
            [r["id"] for r in data["data"]], group="对话", metas=meta)
        caps = {r["name"]: r["capability"] for r in rows}
        self.assertEqual(caps["acme/paint-1"], "image")
        self.assertEqual(caps["acme/movie-1"], "video")
        self.assertEqual(caps["acme/talk-1"], "audio")
        self.assertEqual(caps["acme/chat-1"], "text")

    def test_name_hint_breaks_one_label_catalog(self):
        names = ["seedance-2.0-pro", "flux-1-dev", "cosyvoice-v2",
                 "deepseek-chat", "mystery-1"]
        rows = vendor_catalog.classify(names, group="对话")
        caps = {r["name"]: r["capability"] for r in rows}
        self.assertEqual(caps["seedance-2.0-pro"], "video")
        self.assertEqual(caps["flux-1-dev"], "image")
        self.assertEqual(caps["cosyvoice-v2"], "audio")
        self.assertEqual(caps["deepseek-chat"], "text")
        self.assertEqual(caps["mystery-1"], "text")   # 分组兜底

    def test_entries_capability_never_empty(self):
        rows = catalog_rank.entries(
            ["seedance-x", "unknown-thing", "CaseModel", "casemodel"],
            {}, [], {}, group="生成", domains=["image", "video"])
        self.assertTrue(all(r["capability"] for r in rows), rows)
        self.assertEqual(len(rows), 4)   # 大小写型号不合并


class WizardGuardTests(Base):
    """P1-3/P1-4/P1-5：撞名/截断明示、未知厂商、无 Key、图型号契约。"""

    def test_slug_collision_renamed_not_overwritten(self):
        res = self.client.post("/api/provider-wizard/commit", json={
            "label": "撞名站", "base": "http://127.0.0.1:18099/v1",
            "policy_id": "openai-compatible", "key": FAKE_KEY,
            "models": [{"name": "A B", "capability": "text"},
                       {"name": "A-B", "capability": "image"}]})
        self.assertEqual(res.status_code, 200, res.text)
        body = res.json()
        self.assertEqual(body["count"], 2)
        self.assertEqual(len(body["models"]), 2)
        self.assertTrue(body["renamed"], body)
        caps = sorted(m["capability"] for m in body["models"])
        self.assertEqual(caps, ["image", "text"])

    def test_truncation_is_explicit(self):
        models = [{"name": f"m-{i}", "capability": "text"} for i in range(75)]
        res = self.client.post("/api/provider-wizard/commit", json={
            "label": "多型号站", "base": "http://127.0.0.1:18099/v1",
            "policy_id": "openai-compatible", "key": FAKE_KEY, "models": models})
        self.assertEqual(res.status_code, 200, res.text)
        body = res.json()
        self.assertEqual(body["count"], 60)
        self.assertEqual(body["requested_count"], 75)
        self.assertEqual(body["truncated_count"], 15)
        self.assertIn("未添加", body["warning"])

    def test_unknown_vendor_id_rejected(self):
        res = self.commit("no-such-vendor", [{"name": "x-1", "capability": "text"}])
        self.assertEqual(res.status_code, 400, res.text)
        self.assertIn("不在预设清单", res.json()["detail"])
        self.assertIsNone(provider_store.provider_of("no-such-vendor"))

    def test_no_key_cannot_bypass_via_auth_none(self):
        res = self.client.post("/api/provider-wizard/commit", json={
            "vendor_id": "moonshot", "base": "http://127.0.0.1:18099/v1",
            "auth": {"mode": "none"},
            "models": [{"name": "kimi-k2-0711-preview", "capability": "text"}]})
        self.assertEqual(res.status_code, 400, res.text)
        self.assertIn("Key", res.json()["detail"])
        self.assertIsNone(provider_store.provider_of("moonshot"))

    def test_image_model_on_openai_compatible_gets_image_contract(self):
        starter = model_protocol.starter_contract(
            "openai-compatible", "some-image-1", {"base": "https://x.example/v1"},
            capability="image")
        self.assertEqual(starter["protocol"]["submit"]["path"], "/images/generations")
        self.assertEqual(starter["protocol"]["response"]["mode"], "sync")
        with self.assertRaises(model_protocol.ProtocolError):
            model_protocol.starter_contract(
                "openai-compatible", "some-tts-1", {"base": "https://x.example/v1"},
                capability="audio")


class NewVendorPluginTests(Base):
    """新厂商预置：种子安装后向导可选，base/probe/契约正确。"""

    EXPECT = {
        "siliconflow": ("https://api.siliconflow.cn/v1", "/models"),
        "openrouter": ("https://openrouter.ai/api/v1", "/models"),
        "moonshot": ("https://api.moonshot.cn/v1", "/models"),
        "dashscope": ("https://dashscope.aliyuncs.com", "/compatible-mode/v1/models"),
        "fal": ("https://queue.fal.run", "/"),
    }

    def test_seeded_and_listed(self):
        vendors = {v["id"]: v for v in vendor_catalog.vendors()}
        for vid, (base, probe) in self.EXPECT.items():
            self.assertIn(vid, vendors)
            self.assertEqual(vendors[vid]["sites"][0]["base"], base, vid)
            self.assertEqual(vendors[vid]["probe_path"], probe, vid)
            self.assertTrue(vendors[vid]["models"], vid)

    def test_each_vendor_commit_paths(self):
        cases = [
            ("siliconflow", "Qwen/Qwen3-32B", "text", "/chat/completions"),
            ("siliconflow", "black-forest-labs/FLUX.1-schnell", "image",
             "/images/generations"),
            ("openrouter", "openai/gpt-4o-mini", "text", "/chat/completions"),
            ("moonshot", "kimi-k2-0711-preview", "text", "/chat/completions"),
            ("dashscope", "qwen-max", "text", "/compatible-mode/v1/chat/completions"),
            ("dashscope", "wanx2.1-t2i-turbo", "image",
             "/api/v1/services/aigc/text2image/image-synthesis"),
            ("dashscope", "wan2.2-t2v-plus", "video",
             "/api/v1/services/aigc/video-generation/video-synthesis"),
            ("fal", "fal-ai/flux/dev", "image", "/fal-ai/flux/dev"),
            ("fal", "fal-ai/kling-video/v1/standard/text-to-video", "video",
             "/fal-ai/kling-video/v1/standard/text-to-video"),
        ]
        done = set()
        for vid, name, cap, path in cases:
            if vid in done:
                out = self.adopt(vid, [name])
                self.assertEqual(out.json()["failed"], [], (vid, name, out.text))
                rows = [m for m in provider_store.models(vid) if m["name"] == name]
            else:
                res = self.commit(vid, [{"name": name, "capability": cap}])
                self.assertEqual(res.status_code, 200, (vid, res.text))
                done.add(vid)
                rows = [m for m in provider_store.models(vid) if m["name"] == name]
            self.assertTrue(rows, (vid, name))
            got = rows[0]["protocol"]["submit"]["path"]
            self.assertEqual(got, path, (vid, name))
            self.assertEqual(rows[0]["capability"], cap, (vid, name))

    def test_fal_auth_prefix_is_key(self):
        vendor = vendor_catalog.get("fal") or {}
        self.assertEqual((vendor.get("auth") or {}).get("prefix"), "Key ")

    def test_dashscope_chat_base_for_assistant(self):
        from app import agent_vendors
        cards = {c["id"]: c for c in agent_vendors.catalog()["vendors"]}
        self.assertIn("dashscope", cards)
        base = cards["dashscope"]["modes"][0]["base_url"]
        self.assertEqual(base, "https://dashscope.aliyuncs.com/compatible-mode/v1")
        self.assertNotIn("fal", cards)   # 无 text 领域不进助手卡


class VendorProtocolRegressionTests(Base):
    """2026-12-23 厂商 mock 全链测试揪出的 P0/P1 回归。

    三条都是「commit 能落盘、真跑才炸/静默降级」，现有套件只比对落盘形状
    没拦住，所以这里一律走 build / mock run 把链路走完。
    """

    def test_toapis_ref_validate_idempotent_build_and_run(self):
        """P0-1：分种类 upload 归一成 byKind 落盘后，validate 必须幂等。"""
        preset = vendor_catalog.get("toapis") or {}
        ref = [m for m in preset.get("models") or []
               if str(m.get("protocol") or "").endswith("-ref")]
        self.assertTrue(ref, "toapis 预设应有 ref 型号")
        res = self.commit("toapis", [{"name": ref[0]["name"], "capability": "video"}])
        self.assertEqual(res.status_code, 200, res.text)
        row = provider_store.models("toapis")[-1]
        prov = provider_store.provider_of("toapis")
        self.assertIn("byKind", (row.get("protocol") or {}).get("upload") or {})
        once = model_protocol.validate(row["protocol"], prov["base"])
        twice = model_protocol.validate(once, prov["base"])   # 旧版这里必炸
        self.assertEqual(once, twice)
        ctx = {"prompt": "海边", "params": {},
               "refs": {"images": ["https://cdn.demo/a.png"],
                        "videos": ["https://cdn.demo/b.mp4"], "audios": []}}
        req = model_protocol.build(prov, row, ctx, FAKE_KEY)
        self.assertIn("https://cdn.demo/a.png", json.dumps(req["json"]))
        self.assertIn("https://cdn.demo/b.mp4", json.dumps(req["json"]))
        # mock 响应按契约声明形状合成：taskId=id、status 成功词 completed、
        # urls=result.data。
        seq = [(200, json.dumps({"id": "t1", "status": "queued"}), "application/json"),
               (200, json.dumps({"id": "t1", "status": "completed",
                                 "result": {"data": ["https://cdn.demo/out.mp4"]}}),
                "application/json")]
        with mock.patch.object(model_protocol, "_send",
                               lambda request, timeout, key: seq.pop(0)):
            out = model_protocol.run(prov, row, ctx, key=FAKE_KEY,
                                     sleep=lambda s: None)
        self.assertEqual(out["state"], "finished", out)
        self.assertEqual(out["urls"], ["https://cdn.demo/out.mp4"])

    def test_chat_text_backfill_choices_index_path(self):
        """P0-2：`choices[0].message.content` 必须能回填，不能成功但空文本。"""
        payload = {"choices": [{"message": {"content": "你好"}}]}
        self.assertEqual(http_guard._walk(payload, "choices[0].message.content"), "你好")
        self.assertEqual(external_api._walk(payload, "choices[0].message.content"), "你好")
        # 旧写法不许被 [n] 支持带坏
        rows = {"data": {"results": [{"url": "u1"}, {"url": "u2"}]}}
        self.assertEqual(http_guard._walk(rows, "data.results[].url"), ["u1", "u2"])
        self.assertEqual(external_api._walk(rows, "data.results[].url"), ["u1", "u2"])
        self.assertIsNone(http_guard._walk({"a": []}, "a[3].b"))
        preset = vendor_catalog.get("moonshot") or {}
        text_models = [m for m in preset.get("models") or []
                       if m.get("capability") == "text"]
        self.assertTrue(text_models, "moonshot 预设应有文本型号")
        res = self.commit("moonshot", [{"name": text_models[0]["name"],
                                        "capability": "text"}])
        self.assertEqual(res.status_code, 200, res.text)
        row = provider_store.models("moonshot")[-1]
        prov = provider_store.provider_of("moonshot")
        self.assertEqual(((row.get("protocol") or {}).get("response") or {}).get("text"),
                         "choices[0].message.content")
        with mock.patch.object(
                model_protocol, "_send",
                lambda request, timeout, key: (200, json.dumps(payload),
                                               "application/json")):
            out = model_protocol.run(prov, row, {"prompt": "hi", "params": {}},
                                     key=FAKE_KEY, sleep=lambda s: None)
        self.assertEqual(out.get("text"), "你好", out)

    def test_a2a_long_protocol_name_not_truncated(self):
        """P1：42 字符契约名被截到 40 会回落通用契约、参考图静默丢弃。"""
        preset = vendor_catalog.get("a2afans") or {}
        long_models = [m for m in preset.get("models") or []
                       if len(str(m.get("protocol") or "")) > 40]
        self.assertTrue(long_models, "a2afans 预设应有超 40 字符契约名的型号")
        name, proto_name = long_models[0]["name"], long_models[0]["protocol"]
        cand = [m for m in vendor_catalog.candidates(preset) if m["name"] == name]
        self.assertEqual(cand[0].get("protocol"), proto_name)
        res = self.commit("a2afans", [{"name": name, "capability": "image"}],
                          base="http://127.0.0.1:18099/api/v1")
        self.assertEqual(res.status_code, 200, res.text)
        row = provider_store.models("a2afans")[-1]
        prov = provider_store.provider_of("a2afans")
        ctx = {"prompt": "改图", "params": {},
               "refs": {"images": ["https://cdn.demo/ref.png"],
                        "videos": [], "audios": []}}
        req = model_protocol.build(prov, row, ctx, FAKE_KEY)
        # 带参考图必须切改图端点并真发参考图（通用契约是 generations 且不发）
        self.assertIn("/images/edits", req["url"], req["url"])
        self.assertIn("https://cdn.demo/ref.png", json.dumps(req["json"]))


if __name__ == "__main__":
    unittest.main()
