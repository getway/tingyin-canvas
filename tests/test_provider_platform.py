# -*- coding: utf-8 -*-
"""厂商平台层（密钥 / 三张表 / 协议 v2 / HTTP 守卫）的用例。

为什么单独一个文件：这些模块是「配错就跑不通、跑不通还看不到原因」的地方，
必须能在不联网、不起服务的情况下把每条红线钉住。`test_core.py` 要起假 ComfyUI
和 TestClient，跑一轮十几秒；这里都是纯函数，跑完不到一秒，改协议逻辑时先跑这个。

运行：
  python tests/test_provider_platform.py
"""
from __future__ import annotations

import io
import json
import os
import shutil
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

# 必须在 import app 之前把数据目录指到临时目录；若被 test_core 先 import 过，
# config 已经固定在那边的临时目录里（同样是临时目录），这里不覆盖，避免两份 config。
if not os.environ.get("SIMPLE_DATA_DIR"):
    _TEMP_ROOT = Path(tempfile.mkdtemp(prefix="provider_platform_test_"))
    os.environ["SIMPLE_HOME"] = ""
    os.environ["SIMPLE_DATA_DIR"] = str(_TEMP_ROOT / "data")
    os.environ["SIMPLE_CANVAS_DIR"] = str(_TEMP_ROOT / "data" / "canvases")
    os.environ["SIMPLE_ASSET_DIR"] = str(_TEMP_ROOT / "assets")
    os.environ["SIMPLE_LOG_DIR"] = str(_TEMP_ROOT / "logs")

from app import (agent_events, agent_store, agent_threads, channel_plugins,  # noqa: E402
                 config, domains, error_hints, gen_catalog, http_guard, mcp_server,
                 media, model_draft, model_protocol, plugin_spec, provider_export,
                 provider_policies, provider_store,
                 routes_provider_wizard as provider_wizard, secrets_store, vendor_catalog)


# 假 Key 用拼接写：`open_source_check.py` 的 sk- 正则会按行扫字面量，
# 直接写一整串会被当成真凭据报 P0。运行时它仍然是一条完整的假 Key。
FAKE_KEY = "sk-" + "demo-secret-abcdef123456"


def _wipe() -> None:
    """每个用例从干净的目录开始：三张表 + 密钥 + 助手配置 + MCP 开关。"""
    for file in (provider_store.path(), agent_store.FILE, mcp_server.path(), agent_events.FILE):
        if file.is_file():
            file.unlink()
    secrets = config.DATA_DIR / "secrets"
    if secrets.is_dir():
        shutil.rmtree(secrets, ignore_errors=True)


class Base(unittest.TestCase):
    def setUp(self) -> None:
        config.ensure_dirs()
        _wipe()
        agent_store._MIGRATED[0] = False

    def tearDown(self) -> None:
        _wipe()
        agent_store._MIGRATED[0] = False


# --------------------------------------------------------------------- 密钥

class SecretStoreTests(Base):
    def test_save_read_remove(self):
        ref = secrets_store.save("prov_demo", "sk-abcdef123456")
        self.assertEqual(ref, "prov_demo")
        self.assertEqual(secrets_store.read(ref), "sk-abcdef123456")
        self.assertTrue(secrets_store.exists(ref))
        secrets_store.remove(ref)
        self.assertEqual(secrets_store.read(ref), "")
        self.assertFalse(secrets_store.exists(ref))

    def test_empty_value_clears(self):
        secrets_store.save("prov_demo", "abc")
        self.assertEqual(secrets_store.save("prov_demo", ""), "")
        self.assertFalse(secrets_store.exists("prov_demo"))

    def test_bad_ref_rejected(self):
        # 路径穿越必须被挡住：ref 会被拼成文件名
        for bad in ("../.env", "a/b", "..", ""):
            with self.assertRaises(secrets_store.SecretError):
                secrets_store.save(bad, "x")

    def test_hint_only_tail(self):
        self.assertEqual(secrets_store.hint_of("sk-1234567890"), "••••7890")
        self.assertEqual(secrets_store.hint_of("ab"), "••••")  # 太短的凭据一位都不显示
        self.assertEqual(secrets_store.hint_of(""), "")

    def test_env_wins_over_file(self):
        secrets_store.save("prov_demo", "from-file")
        os.environ["DEMO_PROVIDER_KEY"] = "from-env"
        try:
            self.assertEqual(secrets_store.resolve("DEMO_PROVIDER_KEY", "prov_demo"), "from-env")
            os.environ.pop("DEMO_PROVIDER_KEY")
            self.assertEqual(secrets_store.resolve("DEMO_PROVIDER_KEY", "prov_demo"), "from-file")
        finally:
            os.environ.pop("DEMO_PROVIDER_KEY", None)


# ------------------------------------------------------------------- 三张表

class ProviderStoreTests(Base):
    def test_provider_roundtrip(self):
        row = provider_store.upsert_provider({
            "id": "demo", "label": "演示云", "base": "https://api.demo.com/",
            "policy_id": "openai-compatible",
            "auth": {"mode": "header", "header": "Authorization", "prefix": "Bearer "},
        })
        self.assertEqual(row["id"], "demo")
        self.assertEqual(row["base"], "https://api.demo.com")  # 尾部斜杠被吃掉
        self.assertFalse(row["has_key"])
        provider_store.set_key("demo", "sk-demo-123456")
        self.assertTrue(provider_store.has_key("demo"))
        summary = provider_store.summary()
        self.assertEqual(summary["counts"]["providers"], 1)
        self.assertEqual(summary["counts"]["with_key"], 1)

    def test_bad_base_rejected(self):
        with self.assertRaises(provider_store.StoreError):
            provider_store.upsert_provider({"id": "x", "base": "api.demo.com"})

    def test_unknown_policy_rejected(self):
        with self.assertRaises(provider_store.StoreError):
            provider_store.upsert_provider({"id": "x", "base": "https://a.com",
                                            "policy_id": "nope"})

    def test_cost_estimate_survives_save_and_reaches_catalog(self):
        """估价要能存下来、并且出现在目录行里。

        两处曾经都漏了：`_row` 的白名单没有 `cost_estimate`（插件声明的牌价采纳时
        直接丢），`gen_models()` 拼目录行时也没带（存下来也传不出去）。结果界面
        永远「厂商未提供预估」，只能靠 `gen_catalog` 事后按 id 精确匹配插件声明兜底，
        id 被 40 字上限截断（`…-layer-decomposition-lowprice`）就彻底补不上。
        """
        provider_store.upsert_provider({"id": "demo", "base": "https://api.demo.com"})
        est = {"currency": "CNY", "unit": "次", "rules": [
            {"amount": 0.2875, "per": "duration", "when": {"tier": "480p"},
             "label": "480p · 按秒"},
            {"amount": 1.4375, "label": "默认（480p · 按 5 秒估算）"}]}
        row = provider_store.upsert_model({"provider": "demo", "name": "seedance-x",
                                            "uses": ["generate"], "kinds": ["video"],
                                            "cost_estimate": est})
        self.assertEqual(row["cost_estimate"]["rules"][0]["amount"], 0.2875)
        # 重新读盘也要在：不能只在返回值里有
        self.assertEqual(provider_store.model_of("demo/seedance-x")["cost_estimate"]["rules"][1]["amount"],
                         1.4375)
        catalog_row = next(r for r in provider_store.gen_models()
                           if r["id"] == "demo/seedance-x")
        self.assertIsNotNone(catalog_row["cost_estimate"], "目录行没带上估价")
        hit = http_guard.evaluate_cost(catalog_row["cost_estimate"], {"duration": "10"}, {"duration"})
        self.assertEqual(hit["amount"], 1.4375, "时长有值时应按兜底固定价算（该档没有按秒规则）")

    def test_bad_cost_estimate_does_not_block_saving(self):
        """估价结构坏了就别存，不能连参数一起 400。

        估价只是门面信息，模型本身能跑才是要紧事：老数据带进来一条残缺估价时，
        抛 `StoreError` 会让整个 PUT 失败，用户连改分辨率都改不了。
        """
        provider_store.upsert_provider({"id": "demo", "base": "https://api.demo.com"})
        row = provider_store.upsert_model({"provider": "demo", "name": "t2i",
                                            "cost_estimate": {"rules": "not-a-list"}})
        self.assertIsNone(row["cost_estimate"])
        self.assertEqual(row["params"], {})

    def test_model_id_forced_prefix(self):
        provider_store.upsert_provider({"id": "demo", "base": "https://api.demo.com"})
        row = provider_store.upsert_model({"provider": "demo", "name": "t2i"})
        # 同名型号跨渠道不能共用 id，否则参数与计费会串台
        self.assertEqual(row["id"], "demo/t2i")
        row2 = provider_store.upsert_model({"provider": "demo", "id": "demo/t2i",
                                            "label": "改个名字"})
        self.assertEqual(row2["id"], "demo/t2i")
        self.assertEqual(len(provider_store.models()), 1)

    def test_model_requires_provider(self):
        with self.assertRaises(provider_store.StoreError):
            provider_store.upsert_model({"provider": "ghost", "name": "t2i"})

    def test_delete_provider_blocked_by_models(self):
        provider_store.upsert_provider({"id": "demo", "base": "https://api.demo.com"})
        provider_store.upsert_model({"provider": "demo", "name": "t2i"})
        with self.assertRaises(provider_store.StoreError):
            provider_store.remove_provider("demo")
        provider_store.remove_model("demo/t2i")
        provider_store.remove_provider("demo")
        self.assertEqual(provider_store.providers(), [])

    def test_delete_provider_cascade_removes_models(self):
        """删连接时可以把下面的模型一起清空（界面确认框写明台数，一次删完）。"""
        provider_store.upsert_provider({"id": "demo", "base": "https://api.demo.com"})
        provider_store.upsert_model({"provider": "demo", "name": "t2i"})
        provider_store.upsert_model({"provider": "demo", "name": "t2v"})
        out = provider_store.remove_provider("demo", cascade=True)
        self.assertEqual(out["removed_models"], 2)
        self.assertEqual(sorted(out["models"]), ["demo/t2i", "demo/t2v"])
        self.assertEqual(provider_store.models(), [])
        self.assertEqual(provider_store.providers(), [])

    def test_broken_file_is_reported_not_silently_emptied(self):
        """文件读不出来时必须报错：静默返回空骨架 + 随后写盘 = 把用户数据抹掉（R2）。

        2026-12-11 两次「连接一夜之间全没了」都是这个形状：文件被占用 / 中途替换，
        `_load` 拿到异常就当「没有数据」，下一次加模型或改 Key 把空骨架写回磁盘。
        """
        provider_store.upsert_provider({"id": "demo", "base": "https://api.demo.com"})
        file = provider_store.path()
        file.write_text("{ 这不是 JSON", encoding="utf-8")
        with self.assertRaises(provider_store.StoreError):
            provider_store.providers()
        with self.assertRaises(provider_store.StoreError):
            provider_store.upsert_provider({"id": "ghost", "base": "https://x.example"})
        self.assertEqual(file.read_text(encoding="utf-8"), "{ 这不是 JSON",
                         "坏文件被当成空配置写回了，原内容丢了")

    def test_missing_file_is_a_clean_first_run(self):
        """文件不存在仍是合法首启：空配置，不报错。"""
        file = provider_store.path()
        if file.is_file():
            file.unlink()
        self.assertEqual(provider_store.providers(), [])
        self.assertEqual(provider_store.models(), [])

    def test_empty_write_is_refused_while_data_exists(self):
        """写盘最后一道闸：磁盘上还有东西时，不许用空表覆盖（R2）。

        `_load()` 只挡「读不出来」；这条挡「读得出来，但这次要写的恰好是空的」——
        2026-12-11 三次 `providers.json` 变成 57 字节都是这个形状（某个调用方拿着
        空骨架照样落盘），日志里一句错话都没有，用户只看到「连接全没了」。
        正常删除仍要能清空，所以那两处（remove_provider / remove_model）显式传了
        `allow_empty=True`，不能靠这道闸自己猜。
        """
        provider_store.upsert_provider({"id": "demo", "base": "https://api.demo.com"})
        provider_store.upsert_model({"provider": "demo", "name": "t2i"})
        file = provider_store.path()
        before = file.read_text(encoding="utf-8")
        with self.assertRaises(provider_store.StoreError):
            provider_store._atomic({"providers": [], "models": []})
        self.assertEqual(file.read_text(encoding="utf-8"), before,
                         "空表把已有连接冲掉了")
        provider_store.remove_provider("demo", cascade=True)
        self.assertEqual(provider_store.providers(), [],
                         "显式删除必须还能清空")

    def test_key_never_in_summary(self):
        provider_store.upsert_provider({"id": "demo", "base": "https://api.demo.com"})
        provider_store.set_key("demo", FAKE_KEY)
        blob = json.dumps(provider_store.summary(), ensure_ascii=False)
        self.assertNotIn(FAKE_KEY, blob)
        self.assertIn("••••3456", blob)
        # 落盘的 json 里也不能有明文
        self.assertNotIn(FAKE_KEY, provider_store.path().read_text(encoding="utf-8"))

    def test_catalog_failure_must_warn(self):
        provider_store.upsert_provider({"id": "demo", "base": "https://api.demo.com",
                                        "policy_id": "media-async"})
        # 非 remote 的结果不许「静默成功」：必须带 warning，否则界面会当成已验证
        with self.assertRaises(provider_store.StoreError):
            provider_store.record_catalog("demo", ["demo/a"], source="static_unverified")
        result = provider_store.catalog_result("demo", fetched=None, error="网络不通")
        self.assertEqual(result["source"], "static_unverified")
        self.assertIn("未验证", result["warning"])
        ok = provider_store.catalog_result("demo", fetched=["demo/a", "demo/b"])
        self.assertEqual(ok["source"], "remote")
        self.assertEqual(len(ok["models"]), 2)

    def test_failed_refresh_keeps_last_remote_catalog(self):
        """拉目录失败必须沿用上次成功的远程清单，不能被静态候选冲掉。

        2026-12-29 实测：zzai 拉到 550 个型号后一次 DNS 抖动点刷新，目录被冲成
        3 个静态登记（source=static_unverified），几百个型号在导入面板集体消失。
        """
        provider_store.upsert_provider({"id": "demo", "base": "https://api.demo.com",
                                        "policy_id": "media-async"})
        provider_store.record_catalog("demo", ["demo/a", "demo/b"], source="remote",
                                      meta={"demo/a": {"context_window": 128000}})
        result = provider_store.catalog_result("demo", fetched=None, error="网络不通")
        self.assertEqual(result["source"], "remote", "一次拉取失败把已有远程目录冲掉了")
        self.assertEqual(result["models"], ["demo/a", "demo/b"])
        self.assertIn("沿用", result["warning"])
        self.assertEqual(result["meta"]["demo/a"]["context_window"], 128000)

    def test_key_change_invalidates_catalog(self):
        provider_store.upsert_provider({"id": "demo", "base": "https://api.demo.com",
                                        "policy_id": "openai-compatible"})
        provider_store.record_catalog("demo", ["demo/a"], source="remote")
        self.assertTrue(provider_store.catalog_of("demo")["models"])
        provider_store.set_key("demo", "sk-new")
        # openai-compatible 的策略是换 Key 作废旧目录（权限可能整份变了）
        self.assertEqual(provider_store.catalog_of("demo"), {})

    def test_local_policy_keeps_catalog_on_key_change(self):
        provider_store.upsert_provider({"id": "loc", "base": "http://127.0.0.1:11434/v1",
                                        "policy_id": "local-openai"})
        provider_store.record_catalog("loc", ["loc/m1"], source="remote")
        provider_store.set_key("loc", "whatever")
        self.assertEqual(provider_store.catalog_of("loc")["models"], ["loc/m1"])


# --------------------------------------------------------------- 协议校验

class DomainTaxonomyTests(Base):
    """领域分类（图片 / 文本 / 视频 / 音频 + 多模态）：接入页与应用共用一份口径。

    为什么要钉：分类一旦有两份来源，「连接声明支持视频、模型却挂在图片组」这种
    自相矛盾只能靠人眼看出来。这里钉四件事：词表只有一份、空声明按动作推、
    多模态是判定不是枚举、目录条目带得出「吃什么 → 出什么」。
    """

    def test_vocab_has_four_domains_and_types_grouped(self):
        data = domains.catalog()
        self.assertEqual([d["id"] for d in data["domains"]], ["image", "text", "video", "audio"])
        self.assertIn("multimodal", data["model_domains"])
        # 类型（多模态可选的具体调用方式）按领域分组，且每个都能指回 ops
        grouped = {g["domain"] for g in data["groups"]}
        self.assertEqual(grouped, {"image", "text", "video", "audio"})
        ops_names = {row["op"] for row in data["types"]}
        self.assertIn("image.t2i", ops_names)
        self.assertIn("video.i2v", ops_names)
        self.assertIn("audio.tts", ops_names)

    def test_provider_domains_round_trip_and_fall_back_to_models(self):
        provider_store.upsert_provider({"id": "demo", "label": "示例", "base": "https://x.test",
                                        "domains": ["image", "音频", "video"]})
        self.assertEqual(provider_store.provider_of("demo")["domains"], ["image", "video"])
        # 没声明领域的连接：按它下面的模型汇总（用户在别处加过模型也要显示出来）
        provider_store.upsert_provider({"id": "bare", "label": "未声明", "base": "https://y.test"})
        provider_store.upsert_model({"provider": "bare", "name": "tts", "capability": "audio"})
        rows = {row["id"]: row for row in provider_store.summary()["providers"]}
        self.assertEqual(rows["bare"]["domains_effective"], ["audio"])
        self.assertEqual(rows["demo"]["domains_effective"], ["image", "video"])

    def test_empty_model_domains_derive_from_ops(self):
        info = domains.of({"capability": "image", "capabilities": {"ops": ["image.edit"]}})
        self.assertFalse(info["declared"])
        self.assertEqual(info["domains"], ["image"])
        self.assertEqual(info["io"], {"in": ["text", "image"], "optional": [], "out": ["image"]})
        self.assertFalse(info["multimodal"])

    def test_multimodal_is_a_judgement_not_an_enum(self):
        two_out = domains.of({"capability": "multimodal",
                              "capabilities": {"ops": ["image.t2i", "text.chat"]}})
        self.assertTrue(two_out["multimodal"])
        self.assertEqual(two_out["domains"], ["image", "text"])
        # 「可选素材」不算进「吃什么」：图生视频的参考视频/音频挂了更好，不挂也能跑
        multi_in = domains.io_of(["video.i2v"])
        self.assertEqual(multi_in["in"], ["text", "image"])
        self.assertIn("video", multi_in["optional"])
        self.assertEqual(domains.io_label(multi_in), "文＋图→视")

    def test_registered_model_carries_domains_into_catalog(self):
        provider_store.upsert_provider({"id": "demo2", "label": "示例二", "base": "https://z.test"})
        provider_store.upsert_model({"provider": "demo2", "name": "flux", "capability": "image"})
        row = next(item for item in provider_store.gen_models() if item["id"] == "demo2/flux")
        self.assertEqual(row["domains"], ["image"])
        self.assertEqual(row["domains_label"], ["图片"])
        # 没声明动作时按主领域推 image.t2i：只吃提示词，所以是「文→图」
        self.assertEqual(row["io_label"], "文→图")


class RegisteredModelFacadeTests(Base):
    """登记模型（providers.json）的门面写入：效果示例 cover。

    2026-11-18：应用页点结果图设封面，PATCH 打到 workflow_import 被当成
    「目录只读模型」拒绝；且 gen_models 不输出 cover，写了目录也读不到。
    这两个端点必须一起通，否则用户看到的是「设了没反应 / 刷新又空」。
    """

    def _setup(self):
        provider_store.upsert_provider({
            "id": "demo", "base": "https://api.demo.com",
            "policy_id": "openai-compatible",
        })
        return provider_store.upsert_model({"provider": "demo", "name": "t2i"})

    def test_cover_roundtrip(self):
        row = self._setup()
        mid = row["id"]
        out = provider_store.update_model_facade(mid, {"cover": "/assets/output/demo.png"})
        self.assertEqual(out["cover"], "/assets/output/demo.png")
        # 目录读得回来，应用页刷新才不会变回「还没有效果示例」
        entry = next(m for m in provider_store.gen_models() if m["id"] == mid)
        self.assertEqual(entry["cover"], "/assets/output/demo.png")
        self.assertEqual(provider_store.model_of(mid)["cover"], "/assets/output/demo.png")

    def test_cover_clear(self):
        mid = self._setup()["id"]
        provider_store.update_model_facade(mid, {"cover": "/assets/output/demo.png"})
        out = provider_store.update_model_facade(mid, {"cover": ""})
        self.assertEqual(out["cover"], "")
        self.assertFalse(provider_store.model_of(mid).get("cover"))

    def test_cover_rejects_external_url(self):
        mid = self._setup()["id"]
        with self.assertRaises(Exception):  # workflow_import.ImportFailure
            provider_store.update_model_facade(mid, {"cover": "https://evil.com/x.png"})

    def test_facade_does_not_touch_protocol(self):
        row = self._setup()
        mid = row["id"]
        proto = {"submit": {"path": "/images/generations", "body": {"prompt": "{{prompt}}"}}}
        provider_store.upsert_model({"provider": "demo", "id": mid, "protocol": proto})
        provider_store.update_model_facade(mid, {"cover": "/assets/output/demo.png"})
        self.assertEqual(model_protocol_submit(mid), "/images/generations")


def model_protocol_submit(model_id: str) -> str:
    row = provider_store.model_of(model_id)
    return str(((row or {}).get("protocol") or {}).get("submit", {}).get("path") or "")


class StarterContractTests(Base):
    """目录采纳 / 向导登记：按连接地址分流，别让生图型号变回对话空壳。

    2026-11-18 回归：a2afans 的 policy 是 openai-compatible（目录接口确实是
    OpenAI 风格），一键添加照策略写出 /chat/completions，覆盖掉已修好的生图
    协议，五个型号全 404。这里钉住「base 是 a2afans 就出真生图契约」。
    """

    BASE = "https://openapi.a2afans.cn/api/v1"

    def test_a2afans_base_gets_image_contract(self):
        starter = model_protocol.starter_contract(
            "openai-compatible", "Image 2", {"base": self.BASE})
        proto = model_protocol.validate(starter["protocol"], self.BASE)
        self.assertEqual(proto["submit"]["path"], "/images/generations?mode=async")
        self.assertEqual(proto["response"]["mode"], "async")
        self.assertEqual(proto["poll"]["path"], "/images/tasks/{{task_id}}")
        self.assertEqual(list(starter["params"]), ["prompt", "resolution", "quality", "n"])
        body = proto["submit"]["body"]
        self.assertEqual(body["model"], "Image 2")
        self.assertEqual(body["size"], "{{params.resolution}}")
        self.assertEqual(body["prompt"], "{{prompt}}")
        self.assertNotIn("messages", body)

    def test_base_string_also_routes(self):
        """向导登记只手上有 base 字符串，也要能识别厂商。"""
        starter = model_protocol.starter_contract("openai-compatible", "Image 2", self.BASE)
        self.assertEqual(starter["protocol"]["submit"]["path"],
                         "/images/generations?mode=async")

    def test_other_provider_keeps_policy_default(self):
        starter = model_protocol.starter_contract(
            "openai-compatible", "Image 2", {"base": "https://example.com/v1"})
        self.assertEqual(starter["protocol"]["submit"]["path"], "/chat/completions")
        self.assertEqual(list(starter["params"]), ["prompt"])

    # ---- `"*"` 只兜同族产物（2026-12-09 火山方舟全系文本型号被套成 Seedance）

    STAR_PROVIDER = {"base": "https://ark.example.com/api/v3",
                     "protocols": {"image": "rest-async", "*": "openai-videos"}}

    def test_star_fallback_covers_video_models(self):
        """同族照旧兜：中转站把视频形状写成 `"*"` 时，没单独声明 video 也要吃到。"""
        starter = model_protocol.starter_contract(
            "openai-compatible", "m-video", self.STAR_PROVIDER, capability="video")
        self.assertEqual(starter["protocol"]["submit"]["path"], "/v1/videos")

    def test_star_fallback_does_not_reach_text_models(self):
        """文本走 messages，形状与图像/视频不同族：借视频契约就是把对话发到出片端点。

        火山方舟 `protocols` 里 `"*"` 指向 Seedance，一键采纳目录把 glm / qwen /
        embedding 全系 39 条都套成了 `/contents/generations/tasks`，用户点任何一个
        都是「404 地址或模型名不对」。没有显式 `text` 时应当落回策略默认的对话契约。
        """
        starter = model_protocol.starter_contract(
            "openai-compatible", "glm-5-4", self.STAR_PROVIDER, capability="text")
        self.assertEqual(starter["protocol"]["submit"]["path"], "/chat/completions")
        self.assertEqual(list(starter["params"]), ["prompt"])

    def test_explicit_capability_key_beats_star(self):
        starter = model_protocol.starter_contract(
            "openai-compatible", "m-image", self.STAR_PROVIDER, capability="image")
        self.assertEqual(starter["protocol"]["submit"]["path"], "/v1/generate")

    def test_unknown_model_is_not_empty_shell(self):
        starter = model_protocol.starter_contract("openai-compatible", "Image 99", self.BASE)
        proto = model_protocol.validate(starter["protocol"], self.BASE)
        self.assertTrue(proto["submit"]["path"])
        self.assertEqual(list(starter["params"]), ["prompt", "resolution", "quality", "n"])

    def test_4k_only_model_starts_square_and_hides_other_tiers(self):
        starter = model_protocol.starter_contract(
            "openai-compatible", "Image-2.5-Sunburst-原生API", self.BASE)
        res = starter["params"]["resolution"]
        self.assertEqual(res["default"], "2880x2880")
        self.assertEqual({item["tier"] for item in res["options"]}, {"4K"})


class ProtocolValidateTests(Base):
    def base(self) -> dict:
        return {"base": "https://api.demo.com"}

    def proto(self, **over) -> dict:
        proto = json.loads(json.dumps(model_protocol.presets()["rest-async"]))
        for key, value in over.items():
            proto[key] = value
        return proto

    def test_cross_origin_rejected(self):
        proto = self.proto()
        proto["submit"]["path"] = "https://evil.example/steal"
        proto["submit"]["pathMode"] = "origin"
        with self.assertRaises(model_protocol.ProtocolError) as ctx:
            model_protocol.validate(proto, "https://api.demo.com")
        self.assertIn("不同源", str(ctx.exception))

    def test_same_origin_allowed(self):
        proto = self.proto()
        proto["submit"]["path"] = "https://api.demo.com/v2/generate"
        proto["submit"]["pathMode"] = "origin"
        clean = model_protocol.validate(proto, "https://api.demo.com")
        self.assertEqual(clean["submit"]["path"], "https://api.demo.com/v2/generate")

    def test_forbidden_header_rejected(self):
        proto = self.proto()
        proto["submit"]["headers"] = {"Authorization": "Bearer xxx"}
        with self.assertRaises(model_protocol.ProtocolError) as ctx:
            model_protocol.validate(proto, "https://api.demo.com")
        self.assertIn("不许写", str(ctx.exception))

    def test_secret_placeholder_rejected(self):
        for token in ("apiKey", "token", "secret", "password"):
            proto = self.proto()
            proto["submit"]["body"] = {"prompt": "{{prompt}}", "k": "{{" + token + "}}"}
            with self.assertRaises(model_protocol.ProtocolError, msg=token):
                model_protocol.validate(proto, "https://api.demo.com")

    def test_poll_requires_task_id(self):
        proto = self.proto()
        proto["poll"]["path"] = "/v1/fixed"
        with self.assertRaises(model_protocol.ProtocolError) as ctx:
            model_protocol.validate(proto, "https://api.demo.com")
        self.assertIn("task_id", str(ctx.exception))

    def test_async_requires_task_id(self):
        proto = self.proto()
        proto["response"]["taskId"] = ""
        with self.assertRaises(model_protocol.ProtocolError):
            model_protocol.validate(proto, "https://api.demo.com")

    def test_v1_upgrade(self):
        v1 = {"endpoint": "/v1/gen", "method": "post",
              "request": {"prompt": "{{prompt}}"},
              "response": {"mode": "async", "task_id": "data.id", "urls": "data.out",
                           "query": {"endpoint": "/v1/tasks/{{task_id}}", "method": "get"},
                           "status": {"path": "data.state", "success": ["ok"]}}}
        clean = model_protocol.validate(v1, "https://api.demo.com")
        self.assertEqual(clean["version"], 2)
        self.assertEqual(clean["submit"]["method"], "POST")
        self.assertEqual(clean["poll"]["method"], "GET")
        self.assertEqual(clean["response"]["status"]["success"], ["ok"])

    def test_number_clamped(self):
        proto = self.proto()
        proto["poll"]["interval"] = 0.01
        clean = model_protocol.validate(proto, "https://api.demo.com")
        self.assertGreaterEqual(clean["poll"]["interval"], 0.5)


# ------------------------------------------------------------------- 渲染

class RenderTests(Base):
    def provider(self) -> dict:
        return {"base": "https://api.demo.com",
                "auth": {"mode": "header", "header": "Authorization", "prefix": "Bearer "}}

    def test_missing_var_drops_field(self):
        model = {"protocol": model_protocol.presets()["rest-async"]}
        req = model_protocol.build(self.provider(), model,
                                   {"prompt": "猫", "params": {"width": 1024}}, "k")
        # height 没值 → size 整段消失，而不是 "1024x"
        self.assertNotIn("size", req["json"])
        self.assertEqual(req["json"]["prompt"], "猫")

    def test_mixed_template_drops_whole_field(self):
        # 这条是回归用例：曾经把 "{{w}}x{{h}}" 拼成 "1024x" 发给厂商，
        # 对方只回一句「尺寸非法」，用户完全看不出是自己没填 height
        rendered = model_protocol.render("{{a}}x{{b}}", {"a": 1024})
        self.assertIs(rendered, model_protocol.OMIT)

    def test_whole_placeholder_keeps_type(self):
        self.assertEqual(model_protocol.render("{{n}}", {"n": 5}), 5)
        self.assertEqual(model_protocol.render("{{n}}", {"n": "5"}), "5")

    def test_nested_omission(self):
        out = model_protocol.render({"a": {"b": "{{missing}}"}}, {})
        self.assertEqual(out, {"a": {}})

    def test_auth_injected_at_build_time(self):
        model = {"protocol": model_protocol.presets()["rest-async"]}
        req = model_protocol.build(self.provider(), model, {"prompt": "猫"}, "sk-live-key")
        self.assertEqual(req["headers"]["Authorization"], "Bearer sk-live-key")
        # 协议本身（会被存进 json）里不含任何密钥
        self.assertNotIn("sk-live-key", json.dumps(model, ensure_ascii=False))

    def test_query_auth_mode(self):
        provider = {"base": "https://api.demo.com",
                    "auth": {"mode": "query", "query": "api_key"}}
        model = {"protocol": model_protocol.presets()["rest-async"]}
        req = model_protocol.build(provider, model, {"prompt": "猫"}, "sk-q")
        self.assertEqual(req["params"]["api_key"], "sk-q")
        self.assertNotIn("Authorization", req["headers"])

    def test_preview_masks_key(self):
        model = {"protocol": model_protocol.presets()["rest-async"]}
        out = model_protocol.preview(self.provider(), model, {"prompt": "猫"})
        self.assertTrue(out["ok"])
        self.assertNotIn("sk-", json.dumps(out["request"], ensure_ascii=False))
        self.assertIn("********", out["request"]["headers"]["Authorization"])

    # ---- 结构化数组（火山方舟的 content）与参数类型归一

    EACH_BODY = {
        "model": "{{params.model}}",
        "content": [
            {"type": "text", "text": "{{prompt}}"},
            {"$each": "refs.images", "$limit": 1,
             "$as": {"type": "image_url", "image_url": {"url": "{{item}}"},
                     "role": "first_frame"}},
        ],
        "duration": "{{params.duration}}",
        "watermark": "{{params.watermark}}",
    }

    def test_each_expands_structured_items(self):
        out = model_protocol.render(self.EACH_BODY, {
            "prompt": "猫", "params": {},
            "refs": {"images": ["https://a/1.png", "https://a/2.png"]}})
        # $limit=1：只取第一张，且每个元素被包成上游要的对象
        self.assertEqual(out["content"][1], {
            "type": "image_url", "image_url": {"url": "https://a/1.png"},
            "role": "first_frame"})
        self.assertEqual(len(out["content"]), 2)

    def test_each_disappears_when_source_empty(self):
        # 源为空 → 整个元素消失，同一份模板退化成纯文生视频，不需要第二份契约
        out = model_protocol.render(self.EACH_BODY, {
            "prompt": "猫", "params": {}, "refs": {"images": []}})
        self.assertEqual(out["content"], [{"type": "text", "text": "猫"}])
        omitted = model_protocol._omitted_paths(
            self.EACH_BODY, {"prompt": "猫", "params": {}, "refs": {"images": []}})
        self.assertTrue(any("$each" in row for row in omitted))

    def test_each_only_array_is_omitted_when_empty(self):
        """整段都由 `$each` 组成、素材又没挂 → 整个字段省掉，不发 `[]`。

        `image_with_roles: []` / `audio_with_roles: []` 会被严格校验的接口拒掉；
        而只要数组里还有静态元素（火山方舟的 `content` 那段文本），就不能省。
        """
        body = {"image_with_roles": [
            {"$each": "refs.images", "$as": {"url": "{{item}}", "role": "reference_image"}}]}
        ctx = {"prompt": "猫", "params": {}, "refs": {"images": [], "videos": [], "audios": []}}
        self.assertEqual(model_protocol.render(body, ctx), {})

    def test_each_must_be_array_element(self):
        # 写在对象值里会被渲染成一个无意义的键，保存时就该拦
        proto = {"version": 2,
                 "submit": {"method": "POST", "path": "/x", "pathMode": "append",
                            "headers": {}, "body": {"a": {"$each": "refs.images",
                                                          "$as": {}}}},
                 "response": {"mode": "sync", "urls": "data.url"}}
        with self.assertRaises(model_protocol.ProtocolError):
            model_protocol.validate(proto, "https://api.demo.com")

    def test_param_types_are_coerced(self):
        # duration 声明 int、watermark 声明 bool → 发数字与布尔，不是字符串
        model = {"protocol": {"version": 2,
                              "submit": {"method": "POST", "path": "/x", "pathMode": "append",
                                         "headers": {}, "body": {"duration": "{{params.duration}}",
                                                                 "watermark": "{{params.watermark}}",
                                                                 "seconds": "{{params.seconds}}"}},
                              "response": {"mode": "sync", "urls": "data.url"}},
                 "params": {"duration": {"type": "int"}, "watermark": {"type": "bool"},
                            "seconds": {"type": "text"}}}
        req = model_protocol.build(self.provider(), model,
                                   {"prompt": "猫", "params": {
                                       "duration": "5", "watermark": "true", "seconds": "5"}}, "k")
        self.assertEqual(req["json"]["duration"], 5)
        self.assertIs(req["json"]["watermark"], True)
        # text 声明不动：有的厂商明确要字符串时长
        self.assertEqual(req["json"]["seconds"], "5")


# ---------------------------------------------- 插件参数的标准面（param_standard）

class ParamStandardTests(Base):
    """插件型号的参数必须长成标准面（`param_standard.json`）的样子。

    同一件事在三个包里叫三个名字（`seconds` / `resolution` 档位词 / 「画幅」），
    画布上就是三种控件；`size` 与 `prompt` 更会和派生尺寸、节点提示词框撞车。
    装包时统一，运行期不再加工。
    """

    def test_standard_facet_fills_label_and_options(self):
        from app import param_std
        out = param_std.apply("video", {
            "aspect_ratio": {"default": "9:16"},
            "tier": {"options": [{"value": "480p"}, {"value": "720p"}]},
            "duration": {"min": 4, "max": 15},
        }, "t")
        # 中文名与档位表来自标准面，不从包里抄
        self.assertEqual(out["aspect_ratio"]["label"], "画面比例")
        self.assertEqual(out["tier"]["label"], "分辨率")
        self.assertEqual(out["duration"]["label"], "时长（秒）")
        self.assertEqual([o["value"] for o in out["tier"]["options"]], ["480p", "720p"])
        self.assertEqual(out["aspect_ratio"]["default"], "9:16")
        self.assertEqual((out["duration"]["min"], out["duration"]["max"]), (4, 15))
        # 面板顺序按标准面排，不按包的书写顺序
        self.assertEqual(list(out), ["aspect_ratio", "tier", "duration"])

    def test_unknown_tier_and_private_without_label_are_rejected(self):
        from app import param_std
        with self.assertRaises(ValueError) as ctx:
            param_std.apply("video", {"tier": {"options": [{"value": "4k"}]}}, "t")
        self.assertIn("不在标准表里", str(ctx.exception))
        # 私有开关（厂商独有）允许，但必须自带中文名：裸英文键就是「没标准化」
        with self.assertRaises(ValueError) as ctx:
            param_std.apply("video", {"watermark": {"type": "bool"}}, "t")
        self.assertIn("必须自带中文 label", str(ctx.exception))
        ok = param_std.apply("video", {"watermark": {"type": "bool", "label": "AI 水印"}}, "t")
        self.assertEqual(ok["watermark"]["label"], "AI 水印")

    def test_derived_and_prompt_are_not_knobs(self):
        from app import param_std
        for name in ("size", "prompt", "first_frame", "ref_images"):
            with self.assertRaises(ValueError, msg=name):
                param_std.apply("video", {name: {"type": "text"}}, "t")

    def test_model_overrides_inherit_contract_and_may_only_narrow(self):
        from app import param_std
        base = param_std.apply("video", {
            "tier": {"default": "720p",
                     "options": [{"value": "480p"}, {"value": "720p"}, {"value": "1080p"}]},
        }, "contract")
        out = param_std.apply("video", {"tier": {"options": [{"value": "480p"},
                                                            {"value": "720p"}]}},
                              "model", base=base)
        self.assertEqual([o["value"] for o in out["tier"]["options"]], ["480p", "720p"])
        self.assertEqual(out["tier"]["label"], "分辨率")
        # 型号覆盖的默认值必须在它自己的档位里
        with self.assertRaises(ValueError) as ctx:
            param_std.apply("video", {"tier": {"default": "1080p"}}, "model", base=out)
        self.assertIn("不在它自己的档位里", str(ctx.exception))

    def _pack_paths(self):
        """仓库里所有的包：示例（随仓库走）+ 已装（本机，data/ 不入库）。

        **自动发现**，不再手列清单：手列的后果是新增一家厂商忘了加，它的包怎么写都
        绿——`data/plugins/official.vendor-zzai` 当初就是这么漏掉的（契约还写着
        `ratio`，而同一份清单里的 ark / toapis 已经改成 `aspect_ratio`）。
        """
        from pathlib import Path
        root = Path(__file__).resolve().parent.parent
        paths = sorted((root / "examples" / "plugins").glob("*/manifest.json"))
        paths += sorted((root / "data" / "plugins").glob("official.*/manifest.json"))
        return root, paths

    def test_shipped_packs_are_standardized(self):
        """仓库自带的包必须过同一口径：示例包是第三方照抄的模板，不能自己先乱。"""
        import json
        from app import plugin_spec, gen_catalog, param_std
        root, paths = self._pack_paths()
        self.assertTrue(paths, "没找到任何插件包")
        checked = 0
        for path in paths:
            rel = path.relative_to(root).as_posix()
            mf = plugin_spec.validate_manifest(json.loads(path.read_text(encoding="utf-8")))
            checked += 1
            for name, contract in mf["contracts"].items():
                for key, decl in contract["params"].items():
                    self.assertTrue(str(decl.get("label") or "").strip(),
                                    f"{rel} 的 {name}.{key} 没有中文名")
                    self.assertNotIn(key, param_std.LEGACY,
                                     f"{rel} 的 {name}.{key} 还是上游字段名")
                    if key == "resolution" and str(contract.get("capability") or "") == "image":
                        # 生图允许 `resolution`：那是「虚拟尺寸」（一个值装比例+档位），
                        # 不是档位词冒充像素。**发送形态有两种，都是实测过的**：
                        #   tier   上游只认 1k/2k/4k 档位词（zzai / seedream 系）；
                        #   pixels 上游只收 WIDTHxHEIGHT，档位只是计价口径（A2A Fans）。
                        # 把这里写成「必须是 tier」会把按像素收的那类厂商判死；
                        # 反过来不写 send 才是真错——那等于把像素值当档位词发出去。
                        self.assertIn(str(decl.get("send") or "").strip().lower(),
                                      ("tier", "pixels"), rel)
                        self.assertTrue(any(o.get("aspect_value")
                                            for o in decl.get("options") or []), rel)
                    if key == "resolution" and str(contract.get("capability") or "") == "video":
                        # 视频的 `resolution` 是**上游档位词**（768P / 2K / 4k），不是
                        # 「比例 × 档位」的虚拟尺寸：视频标准面（`tiers.video`）只有
                        # 480p / 720p / 1080p，装不下这类站的真实档位，所以由包自己列。
                        # 这里只钉两件必须成立的事：有选项、而且**不是像素**——
                        # 像素属于生图那套虚拟尺寸，混进视频会直接把 WIDTHxHEIGHT
                        # 当档位词发给只认档位词的上游。
                        values = [str(o.get("value") or "") for o in decl.get("options") or []]
                        self.assertTrue(values, f"{rel} 的 {name}.resolution 没有档位", )
                        self.assertFalse([v for v in values if "x" in v.lower()],
                                         f"{rel} 的 {name}.resolution 混进了像素值，视频请写档位词")
            # 模式与参考上限也要经得起校验：自造词（image.i2i / video.multi）会被
            # 装包时拒掉，而不是运行时静默丢成「文生图」。
            for model in mf["models"]:
                ops = (model.get("capabilities") or {}).get("ops") or []
                self.assertTrue(ops, f"{rel} 的 {model['id']} 没声明任何模式")
                self.assertLessEqual(int((model.get("capabilities") or {})
                                         .get("maxImageReferences", 0)), 64)
            # 出口面板也要是统一的：每条型号都有场景、标准参数进通用段、
            # 私有开关进自定义段，可调项数与控件数同源。
            for model in mf["vendor_models"]:
                declared = ((mf["contracts"].get(model.get("contract") or "") or {})
                            .get("params") or {})
                row = {**model, "provider": model["id"].split("/", 1)[0],
                       "capability": (model.get("outputs") or ["image"])[0],
                       "params": {**declared, **(model.get("params") or {})},
                       "source_kind": "external"}
                out = gen_catalog.enrich(row)
                panel = out.get("param_panel") or {}
                self.assertTrue(panel.get("scene", {}).get("label"),
                                f"{rel} 的 {model['id']} 没有场景（ops 与产物类别不匹配？）")
                self.assertEqual(out["param_count"], panel.get("count"),
                                 f"{rel} 的 {model['id']} 可调项数与控件数不同源")
                for field in panel.get("fields") or []:
                    if field["group"] == "custom":
                        # 自定义段只放厂商私有开关：标准名落进这里说明场景表漏了它，
                        # 同一个旋钮在别的包是通用、在这个包是自定义。
                        self.assertNotIn(field["name"], param_std.LEGACY, rel)
        self.assertGreaterEqual(checked, 2, "至少要有示例包与 zzai 包")

    def test_install_rejects_upstream_param_names_but_reading_tolerates(self):
        """新装包字段名必须标准；已装好的老包仍能读（否则升级一次就「配置损坏」）。"""
        import copy
        import json
        from app import plugin_spec
        root, paths = self._pack_paths()
        demo = next(p for p in paths if p.parent.name == "vendor-demo")
        raw = json.loads(demo.read_text(encoding="utf-8"))
        bad = copy.deepcopy(raw)
        bad["contracts"]["demo-image"]["params"]["ratio"] = {
            "options": [{"value": "1:1"}, {"value": "16:9"}]}
        with self.assertRaises(plugin_spec.PluginError) as ctx:
            plugin_spec.validate_manifest(bad)
        self.assertIn("请改用标准名 aspect_ratio", str(ctx.exception))
        # 读路径（strict=False）放行：老包的 `{{params.ratio}}` 与声明是配套的，
        # 替作者改名等于让请求体丢值。
        plugin_spec.validate_manifest(bad, strict=False)

    def test_install_rejects_wrong_bucket_and_typo(self):
        import copy
        import json
        from app import plugin_spec
        root, paths = self._pack_paths()
        demo = next(p for p in paths if p.parent.name == "vendor-demo")
        raw = json.loads(demo.read_text(encoding="utf-8"))
        for inputs, needle in (({"image": {"max": 2}}, "只能用 images"),
                               ({"images": {"max_ref": 2}}, "未知字段")):
            bad = copy.deepcopy(raw)
            bad["models"][0]["inputs"] = inputs
            with self.assertRaises(plugin_spec.PluginError) as ctx:
                plugin_spec.validate_manifest(bad)
            self.assertIn(needle, str(ctx.exception))

    def test_install_rejects_capability_mismatch(self):
        """音频型号挂「画面比例」是按视频模板批量登记的标志：装包就该拦。"""
        import copy
        import json
        from app import plugin_spec
        root, paths = self._pack_paths()
        raw = json.loads((root / "examples/plugins/vendor-zzai/manifest.json")
                         .read_text(encoding="utf-8"))
        bad = copy.deepcopy(raw)
        audio = copy.deepcopy(bad["models"][0])
        audio.update({"id": "zzai/tts-probe", "kinds": ["audio"], "outputs": ["audio"],
                      "capabilities": {"ops": ["audio.tts"]},
                      "params": {"aspect_ratio": {"options": [{"value": "1:1"}]}}})
        bad["models"].append(audio)
        with self.assertRaises(plugin_spec.PluginError) as ctx:
            plugin_spec.validate_manifest(bad)
        self.assertIn("参数与产物类别不符", str(ctx.exception))

    def test_unknown_model_op_is_rejected_at_install(self):
        """装包时就拦：只校验形状的话，`image.i2i` 能装进来、运行时被静默丢掉。"""
        import json
        import copy
        from pathlib import Path
        from app import plugin_spec
        root = Path(__file__).resolve().parent.parent
        raw = json.loads((root / "examples/plugins/vendor-zzai/manifest.json")
                         .read_text(encoding="utf-8"))
        bad = copy.deepcopy(raw)
        bad["models"][0]["capabilities"]["ops"] = ["video.t2v", "image.i2i"]
        with self.assertRaises(plugin_spec.PluginError) as ctx:
            plugin_spec.validate_manifest(bad)
        self.assertIn("不认识的动作", str(ctx.exception))

    def test_model_ref_limit_survives_install(self):
        import json
        from pathlib import Path
        from app import plugin_spec
        root = Path(__file__).resolve().parent.parent
        raw = json.loads((root / "examples/plugins/vendor-zzai/manifest.json")
                         .read_text(encoding="utf-8"))
        raw["models"][0]["capabilities"]["maxImageReferences"] = 7
        mf = plugin_spec.validate_manifest(raw)
        self.assertEqual(mf["models"][0]["capabilities"]["maxImageReferences"], 7)

    def test_align_renames_control_and_reference_together(self):
        """改名必须成对：只改控件键，`{{params.ratio}}` 就取不到值、整字段被省略。"""
        from app import param_std
        params = {"prompt": {"type": "text"},
                  "ratio": {"type": "select", "options": [{"value": "16:9"}]},
                  "seconds": {"type": "text"}}
        protocol = {"submit": {"path": "/v1/videos",
                               "body": {"prompt": "{{prompt}}",
                                        "size": "{{params.aspect_ratio}}",
                                        "ratio": "{{params.ratio}}",
                                        "seconds": "{{params.seconds}}"}}}
        out_params, out_proto, mapping = param_std.align(params, protocol)
        self.assertEqual(mapping, {"ratio": "aspect_ratio", "seconds": "duration"})
        self.assertEqual(list(out_params), ["prompt", "aspect_ratio", "duration"])
        body = out_proto["submit"]["body"]
        self.assertEqual(body["ratio"], "{{params.aspect_ratio}}")
        self.assertEqual(body["seconds"], "{{params.duration}}")
        # 上游真正要的键名（`ratio` / `seconds`）一个字都不能动
        self.assertEqual(sorted(body), ["prompt", "ratio", "seconds", "size"])

    def test_align_never_overwrites_existing_standard_name(self):
        """两条声明并存时不改名：覆盖等于把用户自己写的那条参数弄丢。"""
        from app import param_std
        params = {"ratio": {"type": "select"}, "aspect_ratio": {"type": "select"}}
        out, proto, mapping = param_std.align(params, {"submit": {"body": {
            "ratio": "{{params.ratio}}"}}})
        self.assertEqual(mapping, {})
        self.assertEqual(sorted(out), ["aspect_ratio", "ratio"])
        self.assertEqual(proto["submit"]["body"]["ratio"], "{{params.ratio}}")

    def test_build_survives_snapshot_mismatch(self):
        """模板与声明来自不同年份快照：老模板引用也要取到值，不能静默少字段。"""
        import copy
        proto = copy.deepcopy(model_protocol.presets()["openai-videos"])
        proto["submit"]["body"] = {"model": "kling",
                                   "ratio": "{{params.ratio}}",
                                   "seconds": "{{params.seconds}}"}
        model = {"params": {"aspect_ratio": {"type": "select"},
                            "duration": {"type": "int"}},
                 "protocol": proto}
        provider = {"id": "demo", "base": "https://api.demo.com", "auth": {"mode": "none"}}
        built = model_protocol.build(provider, model, {"params": {
            "aspect_ratio": "16:9", "duration": 5}})
        self.assertEqual(built["json"]["ratio"], "16:9")
        self.assertEqual(built["json"]["seconds"], 5)

    def test_saving_a_registered_model_keeps_control_and_template_in_step(self):
        """写盘那一处也要成对改：否则用户在接入页存一次，请求体就静默丢参数。"""
        provider_store.upsert_provider({"id": "demo", "base": "https://api.demo.com",
                                        "policy_id": "openai-compatible"})
        row = provider_store.upsert_model({
            "provider": "demo", "name": "kling-probe",
            "params": {"ratio": {"type": "select"}, "seconds": {"type": "text"}},
            "protocol": {"version": 2,
                         "submit": {"path": "/v1/videos", "pathMode": "append",
                                    "body": {"ratio": "{{params.ratio}}",
                                             "seconds": "{{params.seconds}}"}}}})
        self.assertEqual(sorted(row["params"]), ["aspect_ratio", "duration"])
        body = row["protocol"]["submit"]["body"]
        self.assertEqual(body["ratio"], "{{params.aspect_ratio}}")
        self.assertEqual(body["seconds"], "{{params.duration}}")

    def test_registered_rows_carry_no_upstream_param_names(self):
        """存量数据（跑过 `scripts/param_migrate.py` 之后）不该再有老字段名。"""
        import json
        from app import param_std
        file = ROOT / "data" / "providers.json"
        if not file.is_file():
            self.skipTest("没有本机数据文件")
        rows = json.loads(file.read_text(encoding="utf-8")).get("models") or []
        left = [(r.get("id"), name) for r in rows
                for name in (r.get("params") or {}) if name in param_std.LEGACY]
        self.assertEqual(left, [], "存量的上游字段名还没迁移：scripts/param_migrate.py --apply")


# --------------------------------------------------- 素材上限跟着模式走

class VendorDemoTests(Base):
    """示例包是第三方照抄的模板：它必须真能打包、真能出正确的模式，否则文档教错人。

    两件事分开锁：
    ① 打包自检（`scripts/pack_plugin.build` 与服务端 `inspect_zip` 同源）；
    ② 目录出口后的模式与素材上限（`gen_catalog.enrich` 真正消费的那一层）。
    """

    def _manifest(self):
        import json
        from pathlib import Path
        from app import plugin_spec
        root = Path(__file__).resolve().parent.parent
        raw = json.loads((root / "examples/plugins/vendor-demo/manifest.json")
                         .read_text(encoding="utf-8"))
        return plugin_spec.validate_manifest(raw)

    def test_示例包能打包并通过服务端自检(self):
        import sys
        import tempfile
        from pathlib import Path
        root = Path(__file__).resolve().parent.parent
        sys.path.insert(0, str(root / "scripts"))
        try:
            import pack_plugin
        finally:
            sys.path.pop(0)
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "vendor-demo.zip"
            summary = pack_plugin.build(root / "examples/plugins/vendor-demo", out)
        self.assertEqual(summary["profile"], "vendor")
        self.assertEqual(summary["vendor"], "example")
        self.assertEqual(summary["contracts"], 2)
        self.assertEqual(summary["vendor_models"], 2)
        self.assertEqual(summary["appid"], "demo.vendor-example")
        self.assertLessEqual(summary["files"], 12, "最小包不该长成一堆文件")

    def test_图片三档与视频四档都落到界面(self):
        """文档写的是「图片三档 / 视频四档」，示例包自己先要占对位。"""
        from app import gen_catalog
        rows = {}
        for model in self._manifest()["vendor_models"]:
            row = dict(model)
            row["provider"] = model["id"].split("/", 1)[0]
            row["capability"] = (model.get("outputs") or ["image"])[0]
            rows[model["id"]] = gen_catalog.enrich(row)
        image = rows["example/example-image-1"]
        self.assertEqual(image["ops_label"], ["文生图", "图生图", "参考生图"])
        self.assertEqual(image["inputs"]["images"]["max"], 4)
        self.assertEqual(image["source_kind"], "external")
        video = rows["example/example-video-1"]
        self.assertEqual(video["ops_label"],
                         ["文生视频", "图生视频", "首尾帧视频", "参考生视频"])
        self.assertEqual(video["inputs"]["images"]["max"], 4)
        self.assertEqual(video["inputs"]["videos"]["max"], 2)
        self.assertEqual(video["inputs"]["audios"]["max"], 2)

    def test_示例包的两份契约都声明了异步必需的字段(self):
        """异步协议缺 taskId 或 poll.path 里没有 {{task_id}}，运行时才会炸；
        示例包不能给读者一个「装得上但跑不通」的样子。"""
        for name, contract in self._manifest()["contracts"].items():
            proto = contract["protocol"]
            self.assertEqual(proto["response"]["mode"], "async", name)
            self.assertTrue(proto["response"]["taskId"], name)
            self.assertIn("{{task_id}}", proto["poll"]["path"], name)
            self.assertTrue(proto["response"]["urls"], name)


class InputsFromOpsTests(Base):
    """画布只按 `inputs` 决定能挂几张素材：声明了参考生图却没给上限，
    第二张参考图会被静默丢掉（`imageSlotCount` 兜底成 1）。

    反过来也锁住：**本地工作流与纯推导的动作一律不补**。补了会让一条纯文生图模板
    长出上传位，还会被资源层当成「它吃参考图」→ 推成只会编辑。
    """

    @staticmethod
    def _row(ops, caps=None, **kw):
        capabilities = {"ops": list(ops)}
        capabilities.update(caps or {})
        return dict({"source_kind": "external", "capabilities": capabilities}, **kw)

    def test_fills_image_limit_from_capabilities(self):
        row = self._row(["image.t2i", "image.r2i"], {"maxImageReferences": 10},
                        inputs={"images": {"slots": []}})
        gen_catalog._fill_inputs_from_ops(row)
        self.assertEqual(row["inputs"]["images"]["max"], 10)

    def test_falls_back_to_required_slots(self):
        row = self._row(["video.t2v", "video.r2v"], inputs={})
        gen_catalog._fill_inputs_from_ops(row)
        # 只数必填素材：r2v 要 subject（图片）一路，t2v 不要素材。
        # 可选角色不数——按可选数会凭空多出上传位（见下面那条纯文生图用例）。
        self.assertEqual(row["inputs"]["images"]["max"], 1)
        self.assertNotIn("videos", row["inputs"])

    def test_optional_roles_alone_do_not_create_slots(self):
        """纯文生图的云端型号：没声明参考图上限，就不给它装参考槽。"""
        row = self._row(["image.t2i"], inputs={})
        gen_catalog._fill_inputs_from_ops(row)
        self.assertEqual(row["inputs"], {})

    def test_declared_video_audio_limits_survive(self):
        """视频 / 音频参考在动作里全是可选的：声明了张数就得补出来。"""
        row = self._row(["video.t2v", "video.r2v"], {"maxVideoReferences": 3,
                                                     "maxAudioReferences": 2}, inputs={})
        gen_catalog._fill_inputs_from_ops(row)
        self.assertEqual(row["inputs"]["videos"]["max"], 3)
        self.assertEqual(row["inputs"]["audios"]["max"], 2)

    def test_declared_slots_win(self):
        row = self._row(["video.i2v"], {"maxImageReferences": 9},
                        inputs={"images": {"slots": ["first_frame"]}})
        gen_catalog._fill_inputs_from_ops(row)
        self.assertEqual(row["inputs"]["images"]["slots"], ["first_frame"])
        self.assertNotIn("max", row["inputs"]["images"])

    def test_text_model_gets_no_generation_slot(self):
        row = self._row(["text.chat"], inputs={})
        gen_catalog._fill_inputs_from_ops(row)
        self.assertEqual(row["inputs"], {})

    def test_local_workflow_never_gets_inputs(self):
        """本地能吃几张图由契约槽位说，不按动作补（补了文生图模板会长出上传位）。"""
        row = self._row(["image.t2i", "image.r2i"], {"maxImageReferences": 10},
                        source_kind="imported", inputs={})
        gen_catalog._fill_inputs_from_ops(row)
        self.assertEqual(row["inputs"], {})

    def test_derived_ops_do_not_grow_inputs(self):
        """动作是猜的（capabilities 里没写），就不拿它规定张数。"""
        row = {"source_kind": "external", "ops": ["image.t2i"],
               "capabilities": {}, "inputs": {}}
        gen_catalog._fill_inputs_from_ops(row)
        self.assertEqual(row["inputs"], {})


# --------------------------------------------------- 计费档位（1k/2k/4k）

class NativeResolutionTests(Base):
    """界面上的像素档要换成上游认的计费档，否则 400「resolution must be 1k...」。

    zzai 的图片站点只收 `1k/2k/4k`；目录里却按「比例 × 档位」给了像素值
    （1536x864），直接发就被拒。哪些渠道要换由模型自己声明（`send: tier`），
    不要按厂商名写死——a2afans 的 `size` 就吃像素值。
    """

    PARAMS = {"resolution": {
        "type": "select", "default": "1024x1024", "send": "tier",
        "options": [
            {"value": "864x1536", "tier": "1K", "mp": 1.32, "aspect_value": "9:16"},
            {"value": "1024x1024", "tier": "1K", "mp": 1.05, "aspect_value": "1:1"},
            {"value": "1536x864", "tier": "1K", "mp": 1.33, "aspect_value": "16:9"},
            {"value": "2048x2048", "tier": "2K", "mp": 4.19, "aspect_value": "1:1"},
        ]}}

    def test_pixel_choice_becomes_tier_and_ratio(self):
        out = model_protocol.native_values(
            {"params": self.PARAMS}, {"resolution": "1536x864"})
        self.assertEqual(out["resolution"], "1k")
        self.assertEqual(out["ratio"], "16:9")

    def test_custom_size_does_not_invent_ratio(self):
        out = model_protocol.native_values(
            {"params": self.PARAMS}, {"resolution": "1234x1000"})
        self.assertEqual(out["resolution"], "1k")
        self.assertNotIn("ratio", out)

    def test_existing_ratio_is_kept(self):
        out = model_protocol.native_values(
            {"params": self.PARAMS}, {"resolution": "1536x864", "ratio": "1:1"})
        self.assertEqual(out["ratio"], "1:1")

    def test_without_flag_values_pass_through(self):
        params = {"resolution": {"type": "select", "options": self.PARAMS["resolution"]["options"]}}
        out = model_protocol.native_values({"params": params}, {"resolution": "1536x864"})
        self.assertEqual(out["resolution"], "1536x864")
        self.assertNotIn("ratio", out)

    def test_clean_params_keeps_send_flag(self):
        """安装插件 / 导出再导入走白名单重建，`send` 丢了就会退回像素值。"""
        cleaned = model_protocol.clean_params(
            {"resolution": dict(self.PARAMS["resolution"], send="TIER")},
            where="params")
        self.assertEqual(cleaned["resolution"]["send"], "tier")
        # 换档要用的档位元信息在 options 里，也必须原样留下
        self.assertEqual(cleaned["resolution"]["options"][2]["tier"], "1K")
        self.assertEqual(cleaned["resolution"]["options"][2]["aspect_value"], "16:9")

    def test_clean_params_rejects_unknown_send(self):
        # `pixels` 是合法形态（A2A Fans 的 size 只收 WIDTHxHEIGHT），这里换成真正
        # 拼错的词：拼错等于没声明，只能在线上吃 400 才暴露。
        with self.assertRaises(model_protocol.ProtocolError):
            model_protocol.clean_params(
                {"resolution": dict(self.PARAMS["resolution"], send="megapixels")},
                where="params")

    def test_tier_word_is_normalized_to_lowercase(self):
        """老存档/别的客户端可能直接存了 `4K`，而上游校验区分大小写。"""
        out = model_protocol.native_values(
            {"params": self.PARAMS}, {"resolution": "4K"})
        self.assertEqual(out["resolution"], "4k")
        out2 = model_protocol.native_values(
            {"params": self.PARAMS}, {"resolution": "1K", "ratio": "16:9"})
        self.assertEqual(out2["resolution"], "1k")
        self.assertEqual(out2["ratio"], "16:9")

    def test_canvas_aspect_label_is_normalized(self):
        """画布画幅给的是全局枚举全文，上游只认短写法（实测报错：

        `size must be auto or a supported aspect ratio`，实际收到 `16:9 (Widescreen)`）。
        归一放在 `native_values` 这个唯一出口，预览与执行同源。
        """
        cases = {"16:9 (Widescreen)": "16:9",
                 "9:16 (Portrait Widescreen)": "9:16",
                 "4:3 (Standard)": "4:3",
                 "1:1（正方形）": "1:1",
                 "1536x1024": "3:2",
                 "自动": "auto",
                 "16:9": "16:9"}
        params = dict(self.PARAMS, aspect_ratio={"type": "select"})
        for raw, want in cases.items():
            out = model_protocol.native_values({"params": params}, {"aspect_ratio": raw})
            self.assertEqual(out["aspect_ratio"], want, raw)

    def test_pixel_size_param_is_not_normalized(self):
        """`size` 是像素口径的（A2A Fans），化成比例反而是另一类 400。"""
        params = {"size": {"type": "text"}}
        out = model_protocol.native_values({"params": params}, {"size": "1536x1024"})
        self.assertEqual(out["size"], "1536x1024")

    def test_missing_resolution_falls_back_to_declared_default(self):
        """没显式选过尺寸也得发合法档位，不能省掉整段让上游 400。

        画布切到外部模型时 `customParams` 可能还是空的；目录里写着默认值 1024x1024，
        估的价也是按这一档算的，提交时却什么都不发就会拿到
        「resolution must be one of: 1k, 2k, 4k」。
        """
        out = model_protocol.native_values({"params": self.PARAMS}, {})
        self.assertEqual(out["resolution"], "1k")
        self.assertEqual(out["ratio"], "1:1")

    def test_build_sends_tier_default_when_omitted(self):
        proto = {
            "version": 2,
            "submit": {"method": "POST", "path": "/v1/image/generations", "pathMode": "append",
                       "headers": {},
                       "body": {"model": "m", "prompt": "{{prompt}}",
                                "metadata": {"resolution": "{{params.resolution}}",
                                             "ratio": "{{params.ratio}}"}},
                       "bodyMode": "json"},
            "response": {"mode": "async", "taskId": "id", "urls": "data.url"},
            "poll": {"method": "GET", "path": "/tasks/{{task_id}}", "pathMode": "append",
                     "headers": {}},
        }
        req = model_protocol.build(
            {"base": "https://api.demo.com"}, {"protocol": proto, "params": self.PARAMS},
            {"prompt": "猫", "params": {}}, "k")
        self.assertEqual(req["json"]["metadata"], {"resolution": "1k", "ratio": "1:1"})

    def test_preview_omitted_matches_rendered_body(self):
        proto = {
            "version": 2,
            "submit": {"method": "POST", "path": "/v1/image/generations", "pathMode": "append",
                       "headers": {},
                       "body": {"model": "m", "prompt": "{{prompt}}",
                                "metadata": {"resolution": "{{params.resolution}}"}},
                       "bodyMode": "json"},
            "response": {"mode": "async", "taskId": "id", "urls": "data.url"},
            "poll": {"method": "GET", "path": "/tasks/{{task_id}}", "pathMode": "append",
                     "headers": {}},
        }
        out = model_protocol.preview(
            {"base": "https://api.demo.com"}, {"protocol": proto, "params": self.PARAMS},
            {"prompt": "猫", "params": {}})
        self.assertTrue(out["ok"])
        self.assertEqual(out["request"]["json"]["metadata"], {"resolution": "1k"})
        self.assertNotIn("metadata.resolution", out["omitted"])

    def test_build_sends_tier(self):
        proto = {
            "version": 2,
            "submit": {"method": "POST", "path": "/v1/image/generations", "pathMode": "append",
                       "headers": {},
                       "body": {"model": "m", "prompt": "{{prompt}}",
                                "metadata": {"resolution": "{{params.resolution}}",
                                             "ratio": "{{params.ratio}}"}},
                       "bodyMode": "json"},
            "response": {"mode": "async", "taskId": "id", "urls": "data.url"},
            "poll": {"method": "GET", "path": "/tasks/{{task_id}}", "pathMode": "append",
                     "headers": {}},
        }
        req = model_protocol.build(
            {"base": "https://api.demo.com"}, {"protocol": proto, "params": self.PARAMS},
            {"prompt": "猫", "params": {"resolution": "1536x864"}}, "k")
        self.assertEqual(req["json"]["metadata"], {"resolution": "1k", "ratio": "16:9"})


# --------------------------------------------------------------- HTTP 守卫

class HttpGuardTests(Base):
    def test_200_with_error_body(self):
        body = json.dumps({"error": {"message": "quota exceeded"}})
        self.assertIn("quota exceeded", http_guard.check_response(200, body, "application/json"))

    def test_200_with_code_error(self):
        body = json.dumps({"code": 40001, "msg": "model not found"})
        reason = http_guard.check_response(200, body, "application/json")
        self.assertIn("40001", reason)
        self.assertIn("model not found", reason)

    def test_success_body_is_clean(self):
        body = json.dumps({"code": 0, "data": {"task_id": "t1"}})
        self.assertEqual(http_guard.check_response(200, body, "application/json"), "")
        body2 = json.dumps({"data": {"task_id": "t1"}})
        self.assertEqual(http_guard.check_response(200, body2, "application/json"), "")

    def test_success_false_is_error(self):
        self.assertTrue(http_guard.check_response(200, json.dumps({"success": False}), ""))

    def test_http_error_has_chinese_hint(self):
        reason = http_guard.check_response(401, "nope", "", "sk-abc")
        self.assertIn("401", reason)
        self.assertIn("Key", reason)

    def test_error_cost_hint_from_upstream(self):
        body = json.dumps({"error": {
            "code": "insufficient_user_quota",
            "message": ("Insufficient balance: this request needs ¥0.280350 available to start. "
                        "The amount is held while it runs, and only the actual cost is charged."),
        }})
        reason = http_guard.check_response(403, body, "application/json")
        self.assertIn("403", reason)
        self.assertIn("本次需预占 ¥0.28035", reason)
        self.assertIn("实际按用量结算", reason)

    def test_status_code_is_not_a_cost(self):
        reason = http_guard.check_response(403, "code=403", "")
        self.assertNotIn("本次需预占", reason)
        self.assertNotIn("预估费用", reason)

    def test_not_activated_model_is_named_as_such(self):
        """404 不等于「地址或模型名不对」：账号没开通这个模型时上游也回 404。

        原文（火山方舟实测）：`Your account 2120819875 has not activated the model
        doubao-seedance-2-0-mini-260615. Please activate the model service in the Ark
        Console.` 照状态码写成「地址或模型名不对」，用户就去改地址和型号，越改越远。
        """
        body = json.dumps({"error": {"code": "ModelNotOpen", "message": (
            "Your account 2120819875 has not activated the model "
            "doubao-seedance-2-0-mini-260615. Please activate the model service in the "
            "Ark Console. Request id: 02179682302720318d6e3628ce906dcdb201e7d3c05ff329ec720")}})
        reason = http_guard.check_response(404, body, "application/json")
        self.assertIn("404", reason)
        self.assertIn("还没开通该模型", reason)
        self.assertNotIn("地址或模型名不对", reason)
        # 正文照样原样带出来（含 request id），便于对上游工单
        self.assertIn("02179682302720318d6e3628ce906dcdb201e7d3c05ff329ec720", reason)
        # 403 也算「没这个模型的权限」，同一条提示
        self.assertIn("还没开通该模型", http_guard.check_response(403, body, "application/json"))
        # 没开通字样时 404 还是老文案：不能把所有 404 都归成开通问题
        self.assertIn("地址或模型名不对", http_guard.check_response(404, "not found", ""))

    def test_normalize_cost_declaration(self):
        est = http_guard.normalize_cost(
            {"amount": "¥0.28", "unit": "次", "basis": "estimate"})
        self.assertEqual(est["amount"], 0.28)
        self.assertEqual(est["currency"], "CNY")
        self.assertEqual(est["basis"], "estimate")
        self.assertEqual(http_guard.format_cost(est), "¥0.28 / 次")
        self.assertIsNone(http_guard.normalize_cost({"amount": "code=403"}))

    def test_cost_rules_are_plugin_defined_and_unified(self):
        est = http_guard.normalize_cost({
            "currency": "CNY", "unit": "次", "note": "按秒计费",
            "rules": [
                {"amount": 0.056, "per": "seconds",
                 "when": {"seconds": {"min": 1, "max": 5}}, "label": "5 秒内"},
                {"amount": 0.08, "per": "seconds",
                 "when": {"seconds": {"min": 6}}, "label": "长视频"},
            ],
        })
        short = http_guard.evaluate_cost(est, {"seconds": 5}, {"seconds"})
        self.assertEqual(short["amount"], 0.28)
        self.assertEqual(short["matched"], 0)
        self.assertEqual(short["text"], "¥0.28 / 次")
        self.assertEqual(short["label"], "5 秒内")
        long = http_guard.evaluate_cost(est, {"seconds": 8}, {"seconds"})
        self.assertEqual(long["amount"], 0.64)
        self.assertEqual(long["matched"], 1)
        self.assertIsNone(http_guard.evaluate_cost(est, {}, {"seconds"}),
                          "缺参数不该拿 0 冒充免费")

    def test_cost_rule_rejects_expression_and_unknown_op(self):
        with self.assertRaises(ValueError):
            http_guard.normalize_cost({"rules": [{"amount": "0.056*seconds"}]})
        with self.assertRaises(ValueError):
            http_guard.normalize_cost({"rules": [
                {"amount": 0.1, "when": {"seconds": {"regex": "5"}}}]})

    def test_scrub_three_encodings(self):
        key = "sk-ab/cd+ef12345"
        from urllib.parse import quote, quote_plus
        text = f"raw={key} url={quote(key, safe='')} form={quote_plus(key)}"
        out = http_guard.scrub(text, key)
        self.assertNotIn(key, out)
        self.assertNotIn(quote(key, safe=""), out)
        self.assertNotIn(quote_plus(key), out)

    def test_scrub_generic_key_shape(self):
        leak = "sk-" + "abcdefgh12345678"
        out = http_guard.scrub("invalid api key: " + leak)
        self.assertNotIn(leak, out)

    def test_scrub_bearer(self):
        out = http_guard.scrub("Authorization: Bearer abcdefghijklmnop")
        self.assertNotIn("abcdefghijklmnop", out)

    def test_redirect_rules(self):
        allowed = http_guard.redirect_allowed(
            "GET", "https://a.com/x", "https://a.com/y",
            has_custom_headers=False, has_query=False, has_body=False)
        self.assertEqual(allowed, "")
        # 带凭据头、跨源、HTTPS 降级，三种都必须拒
        self.assertTrue(http_guard.redirect_allowed(
            "GET", "https://a.com/x", "https://a.com/y",
            has_custom_headers=True, has_query=False, has_body=False))
        self.assertTrue(http_guard.redirect_allowed(
            "GET", "https://a.com/x", "https://b.com/y",
            has_custom_headers=False, has_query=False, has_body=False))
        self.assertTrue(http_guard.redirect_allowed(
            "GET", "https://a.com/x", "http://a.com/y",
            has_custom_headers=False, has_query=False, has_body=False))
        self.assertTrue(http_guard.redirect_allowed(
            "POST", "https://a.com/x", "https://a.com/y",
            has_custom_headers=False, has_query=False, has_body=True))

    def test_balance_failure_is_none_not_zero(self):
        # 失败必须 None：0 是有效余额，显示成 0 会让用户以为钱用完了
        miss = http_guard.balance_of({"data": {}}, "data.balance")
        self.assertIsNone(miss["value"])
        self.assertFalse(miss["verified"])
        zero = http_guard.balance_of({"data": {"balance": 0}}, "data.balance")
        self.assertEqual(zero["value"], 0.0)
        self.assertTrue(zero["verified"])
        bad = http_guard.balance_of({"data": {"balance": "n/a"}}, "data.balance")
        self.assertIsNone(bad["value"])


# ------------------------------------------------------------------- 执行

class RunTests(Base):
    def provider(self) -> dict:
        return {"base": "https://api.demo.com",
                "auth": {"mode": "header", "prefix": "Bearer "}}

    def model(self) -> dict:
        return {"protocol": model_protocol.presets()["rest-async"]}

    def test_submit_not_retried(self):
        calls = []

        def fake_send(request, timeout, key):
            calls.append(request["url"])
            raise model_protocol.httpx.TimeoutException("boom")

        with mock.patch.object(model_protocol, "_send", fake_send):
            with self.assertRaises(model_protocol.ProtocolError) as ctx:
                model_protocol.submit(self.provider(), self.model(), {"prompt": "猫"}, "k")
        # 付费提交只发一次：重发可能生成两份、扣两次钱
        self.assertEqual(len(calls), 1)
        self.assertIn("没有自动重试", str(ctx.exception))

    def test_poll_retries_then_finishes(self):
        seq = [
            (200, json.dumps({"data": {"task_id": "t1"}}), "application/json"),  # submit
            (503, "busy", ""),                                                   # poll 1
            (200, json.dumps({"data": {"status": "succeeded",
                                       "results": [{"url": "https://cdn.demo/a.png"}]}}),
             "application/json"),                                                # poll 2
        ]
        seen = []

        def fake_send(request, timeout, key):
            seen.append(request["url"])
            return seq.pop(0)

        with mock.patch.object(model_protocol, "_send", fake_send):
            result = model_protocol.run(self.provider(), self.model(), {"prompt": "猫"},
                                        key="k", sleep=lambda s: None)
        self.assertEqual(result["state"], "finished")
        self.assertEqual(result["urls"], ["https://cdn.demo/a.png"])
        self.assertEqual(result["task_id"], "t1")
        self.assertEqual(len(seen), 3)

    def test_poll_gives_up_after_max_retries(self):
        model = self.model()
        model["protocol"]["poll"]["maxRetries"] = 1
        model["protocol"]["poll"]["retryStatuses"] = [503]
        seq = [(200, json.dumps({"data": {"task_id": "t1"}}), "application/json")] + \
              [(503, "busy", "")] * 5

        def fake_send(request, timeout, key):
            return seq.pop(0)

        with mock.patch.object(model_protocol, "_send", fake_send):
            result = model_protocol.run(self.provider(), model, {"prompt": "猫"},
                                        key="k", sleep=lambda s: None)
        self.assertEqual(result["state"], "failed")
        self.assertIn("查询失败", result["message"])

    def test_cancel_does_not_resubmit(self):
        urls = []

        def fake_send(request, timeout, key):
            urls.append(request["url"])
            if request["method"] == "POST":
                return 200, json.dumps({"data": {"task_id": "t1"}}), "application/json"
            return 200, json.dumps({"data": {"status": "running"}}), "application/json"

        with mock.patch.object(model_protocol, "_send", fake_send):
            result = model_protocol.run(self.provider(), self.model(), {"prompt": "猫"},
                                        key="k", sleep=lambda s: None,
                                        should_stop=lambda: True)
        self.assertEqual(result["state"], "canceled")
        self.assertEqual(len([u for u in urls if u.endswith("/v1/generate")]), 1)
        self.assertIn("没有重新提交", result["message"])

    def test_async_result_keeps_the_request_audit(self):
        # 任务记录要能回答「我们到底发了什么」：异步分支以前把 audit 丢了，
        # 任务里 `request` 永远是 {}，上游说参数不对时无从对证。
        seq = [
            (200, json.dumps({"data": {"task_id": "t1"}}), "application/json"),
            (200, json.dumps({"data": {"status": "succeeded",
                                       "results": [{"url": "https://cdn.demo/a.png"}]}}),
             "application/json"),
        ]

        def fake_send(request, timeout, key):
            return seq.pop(0)

        with mock.patch.object(model_protocol, "_send", fake_send):
            result = model_protocol.run(self.provider(), self.model(), {"prompt": "猫"},
                                        key="k", sleep=lambda s: None)
        audit = result.get("audit") or {}
        self.assertTrue(str(audit.get("url") or "").endswith("/v1/generate"))
        self.assertIn("猫", str(audit.get("body") or ""))

    def test_task_failed_reports_reason(self):
        seq = [
            (200, json.dumps({"data": {"task_id": "t1"}}), "application/json"),
            (200, json.dumps({"data": {"status": "failed", "error": "nsfw detected"}}),
             "application/json"),
        ]

        def fake_send(request, timeout, key):
            return seq.pop(0)

        with mock.patch.object(model_protocol, "_send", fake_send):
            result = model_protocol.run(self.provider(), self.model(), {"prompt": "猫"},
                                        key="k", sleep=lambda s: None)
        self.assertEqual(result["state"], "failed")
        self.assertIn("nsfw", result["message"])


# ------------------------------------------------------- 参考素材上传（加固）

class _FakeClient:
    """按脚本回放的假 httpx.Client：脚本项是异常就抛，是响应就返回。"""

    def __init__(self, script: list) -> None:
        self.script = script
        self.calls: list[dict] = []

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def request(self, method, url, **kwargs):
        self.calls.append({"method": method, "url": url, "kwargs": kwargs})
        item = self.script.pop(0)
        if isinstance(item, Exception):
            raise item
        return item


class UploadHardeningTests(Base):
    """参考素材上传：写超时不跟着 connect 走、失败会重试、大图先压一版。

    这一路上出过的现象是 `WriteTimeout（The write operation timed out）`——连接是通的，
    只是 20–38MB 的 4K PNG 推不动，报错还被提示库翻成「确认 ComfyUI 已启动」。
    """

    def provider(self) -> dict:
        return {"base": "https://api.demo.com",
                "auth": {"mode": "header", "prefix": "Bearer "}}

    def model(self) -> dict:
        return {"protocol": model_protocol.presets()["openai-videos"]}

    def _ref_file(self) -> Path:
        path = Path(tempfile.mkdtemp(prefix="upl_")) / "frame.png"
        path.write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 64)
        return path

    def test_write_timeout_is_not_the_connect_default(self):
        # 只写 `httpx.Timeout(CONNECT_TIMEOUT, read=…)` 时 write 会退回 10s；
        # 上传长 body 就是被这 10s 判死的。写超时现在与 read 同档。
        with model_protocol._client("https://api.demo.com/v1/files/upload",
                                    model_protocol.READ_TIMEOUT) as client:
            self.assertEqual(client.timeout.read, model_protocol.READ_TIMEOUT)
            self.assertEqual(client.timeout.write, client.timeout.read)
            self.assertGreater(client.timeout.write, model_protocol.CONNECT_TIMEOUT)
        # 短档调用（探测 / 轮询）也不许回落到 10s 以下
        with model_protocol._client("https://api.demo.com/v1/models", 5.0) as short:
            self.assertEqual(short.timeout.write, model_protocol.CONNECT_TIMEOUT)

    def test_upload_retries_write_timeout_then_succeeds(self):
        ok = model_protocol.httpx.Response(
            200, json={"data": {"url": "https://cdn.demo/frame.png"}})
        client = _FakeClient([model_protocol.httpx.WriteTimeout("The write operation timed out"),
                              ok])
        ctx = {"prompt": "猫", "refs": {"images": ["/assets/input/frame.png"]}}
        with mock.patch.object(media, "resolve_ref", lambda _ref: self._ref_file()), \
                mock.patch.object(model_protocol, "_client", lambda *a, **k: client), \
                mock.patch.object(model_protocol.time, "sleep", lambda _s: None):
            model_protocol._upload_refs(self.provider(), model_protocol.presets()["openai-videos"],
                                        ctx, "k")
        # 传了两次：第一次写超时，重试成功；提交体因此拿到的是上游链接
        self.assertEqual(len(client.calls), 2)
        self.assertEqual(ctx["refs"]["images"], ["https://cdn.demo/frame.png"])

    def test_upload_gives_up_with_actionable_reason(self):
        client = _FakeClient([model_protocol.httpx.WriteTimeout("The write operation timed out")]
                             * model_protocol.UPLOAD_ATTEMPTS)
        ctx = {"prompt": "猫", "refs": {"images": ["/assets/input/frame.png"]}}
        with mock.patch.object(media, "resolve_ref", lambda _ref: self._ref_file()), \
                mock.patch.object(model_protocol, "_client", lambda *a, **k: client), \
                mock.patch.object(model_protocol.time, "sleep", lambda _s: None):
            with self.assertRaises(model_protocol.ProtocolError) as raised:
                model_protocol._upload_refs(self.provider(),
                                            model_protocol.presets()["openai-videos"], ctx, "k")
        text = str(raised.exception)
        self.assertIn("WriteTimeout", text)
        self.assertIn("已重试", text)

    def test_big_image_is_shrunk_before_upload(self):
        from PIL import Image
        path = Path(tempfile.mkdtemp(prefix="upl_big_")) / "big.png"
        # 噪声图压不动：3.3MP 的 PNG 直接就是 MB 级，正好是「原图直传」的现场
        raw = os.urandom(2200 * 1500 * 3)
        Image.frombytes("RGB", (2200, 1500), raw).save(path)
        packed = model_protocol._pack_image(path)
        self.assertIsNotNone(packed, "长边超 2048 的图必须压一版")
        name, data, ctype = packed
        self.assertTrue(name.endswith(".jpg"))
        self.assertEqual(ctype, "image/jpeg")
        self.assertLess(len(data), path.stat().st_size)
        width, height = Image.open(io.BytesIO(data)).size
        self.assertEqual(max(width, height), model_protocol.UPLOAD_MAX_EDGE)

    def test_small_image_uploaded_as_is(self):
        from PIL import Image
        path = Path(tempfile.mkdtemp(prefix="upl_small_")) / "small.png"
        Image.new("RGB", (64, 64), (10, 20, 30)).save(path)
        self.assertIsNone(model_protocol._pack_image(path))

    def test_write_timeout_hint_is_not_about_comfyui(self):
        text = error_hints.with_hint("请求失败：WriteTimeout（The write operation timed out）")
        self.assertIn("请求体", text)
        self.assertNotIn("ComfyUI", text)
        # 读超时那条维持原样：它确实多半是执行端没应答
        self.assertIn("ComfyUI", error_hints.hint_for("Connection refused"))


# ------------------------------------------------- 带素材换端点 / 内联参考图

class RefsEndpointTests(Base):
    """`submit.whenRefs` + `submit.refsMode = base64`。

    现场：A2A Fans 的型号只登记了文生图（`/images/generations`）——用户连了参考图点生成，
    图被静默丢掉，提示词里只剩 `<Picture 1>` 这串文字，出来的是一张全新的图。
    它家的改图端点是另一个（`/images/edits`），JSON 体直接收 base64，没有素材上传端点。
    """

    def provider(self) -> dict:
        return {"base": "https://api.demo.com",
                "auth": {"mode": "header", "prefix": "Bearer "}}

    def protocol(self) -> dict:
        return {
            "version": 2,
            "submit": {
                "method": "POST", "path": "/images/generations?mode=async",
                "pathMode": "append", "headers": {}, "bodyMode": "json",
                "body": {"model": "M", "prompt": "{{prompt}}",
                         "size": "{{params.size}}"},
                "whenRefs": {
                    "path": "/images/edits?mode=async", "bodyMode": "json",
                    "refsMode": "base64",
                    "body": {"model": "M", "prompt": "{{prompt}}",
                             "images": "{{refs.images}}"},
                },
            },
            "response": {"mode": "async", "taskId": "task_id", "urls": "data[].url",
                         "status": {"path": "status", "success": ["succeeded"],
                                    "failed": ["failed"]}},
            "poll": {"path": "/images/tasks/{{task_id}}"},
        }

    def model(self) -> dict:
        return {"protocol": self.protocol()}

    def _img(self, size=(64, 64)) -> Path:
        from PIL import Image
        path = Path(tempfile.mkdtemp(prefix="refs_")) / "ref.png"
        Image.new("RGB", size, (200, 40, 60)).save(path)
        return path

    def ctx(self, refs=None) -> dict:
        return {"prompt": "把衣服变粉色", "params": {"size": "1024x1024"},
                "refs": refs or {"images": [], "videos": [], "audios": []}}

    def test_without_refs_uses_the_main_endpoint(self):
        req = model_protocol.build(self.provider(), self.model(), self.ctx())
        self.assertTrue(req["url"].endswith("/images/generations?mode=async"))
        self.assertNotIn("images", req["json"])

    def test_with_refs_switches_endpoint_and_inlines_base64(self):
        path = self._img()
        with mock.patch.object(media, "resolve_ref", lambda _ref: path):
            req = model_protocol.build(self.provider(), self.model(),
                                       self.ctx({"images": ["/assets/input/ref.png"]}))
        self.assertTrue(req["url"].endswith("/images/edits?mode=async"))
        images = req["json"]["images"]
        self.assertEqual(len(images), 1)
        # 本地路径必须变成 data URL：原样发过去上游取不到，参考图等于没给
        self.assertTrue(images[0].startswith("data:image/"))
        self.assertIn(";base64,", images[0])
        self.assertNotIn("/assets/", images[0])

    def test_http_refs_pass_through_untouched(self):
        ctx = self.ctx({"images": ["https://cdn.demo/a.png"]})
        req = model_protocol.build(self.provider(), self.model(), ctx)
        self.assertTrue(req["url"].endswith("/images/edits?mode=async"))
        self.assertEqual(req["json"]["images"], ["https://cdn.demo/a.png"])

    def test_missing_local_ref_is_a_clear_error(self):
        with mock.patch.object(media, "resolve_ref", lambda _ref: None):
            with self.assertRaises(model_protocol.ProtocolError) as raised:
                model_protocol.build(self.provider(), self.model(),
                                     self.ctx({"images": ["/assets/input/gone.png"]}))
        self.assertIn("找不到文件", str(raised.exception))

    def test_bad_refs_mode_is_rejected_at_validate(self):
        proto = self.protocol()
        proto["submit"]["whenRefs"]["refsMode"] = "base65"
        with self.assertRaises(model_protocol.ProtocolError) as raised:
            model_protocol.validate(proto, "https://api.demo.com")
        self.assertIn("refsMode", str(raised.exception))

    def test_when_refs_cannot_point_to_another_host(self):
        # 与主提交同一套红线：覆盖路径也必须同源，否则一份配置能把 Key 发去别处
        proto = self.protocol()
        proto["submit"]["whenRefs"]["path"] = "https://evil.demo.com/images/edits"
        proto["submit"]["whenRefs"]["pathMode"] = "origin"
        with self.assertRaises(model_protocol.ProtocolError):
            model_protocol.validate(proto, "https://api.demo.com")


# --------------------------------------------------------------- 助手凭据

class AgentKeyTests(Base):
    def test_key_not_written_plain(self):
        agent_store.upsert({"name": "demo", "base_url": "https://api.demo.com/v1",
                            "models": ["m1"], "api_key": "sk-agent-secret"})
        raw = agent_store.FILE.read_text(encoding="utf-8")
        self.assertNotIn("sk-agent-secret", raw)
        public = agent_store.list_agents()[0]
        self.assertTrue(public["has_key"])
        self.assertEqual(public["key_hint"], "••••cret")
        # 运行时仍能取到明文（provider 层靠这个发请求）
        runtime = agent_store.get_agent(public["id"], raw=True)
        self.assertEqual(runtime["_key"], "sk-agent-secret")

    def test_update_without_key_keeps_key(self):
        agent = agent_store.upsert({"name": "demo", "api_key": "sk-keep-me"})
        agent_store.upsert({"temperature": 0.3}, agent["id"])
        runtime = agent_store.get_agent(agent["id"], raw=True)
        self.assertEqual(runtime["_key"], "sk-keep-me")

    def test_clear_sentinel_removes_file(self):
        agent = agent_store.upsert({"name": "demo", "api_key": "sk-temp"})
        agent_store.upsert({"api_key": "__clear__"}, agent["id"])
        runtime = agent_store.get_agent(agent["id"], raw=True)
        self.assertEqual(runtime["_key"], "")
        self.assertFalse((config.DATA_DIR / "secrets" /
                          (agent_store.secret_ref(agent["id"]) + ".key")).is_file())

    def test_legacy_plain_key_migrated(self):
        # 手写一份老格式 json（明文 _key），模拟升级前的数据
        legacy = {"agents": [{"id": "old-1", "name": "老助手",
                              "base_url": "https://api.old.com/v1",
                              "_key": "sk-legacy-plain", "models": ["m"]}],
                  "bindings": {}, "sessions": {}, "deleted": []}
        agent_store.FILE.parent.mkdir(parents=True, exist_ok=True)
        agent_store.FILE.write_text(json.dumps(legacy, ensure_ascii=False), encoding="utf-8")
        agent_store._MIGRATED[0] = False
        data = agent_store.read()
        self.assertEqual(data["agents"][0]["_key"], "sk-legacy-plain")
        after = json.loads(agent_store.FILE.read_text(encoding="utf-8"))
        self.assertNotIn("_key", after["agents"][0])
        self.assertEqual(after["agents"][0]["key_ref"], "agent_old-1")
        self.assertTrue((config.DATA_DIR / "secrets" / "agent_old-1.key").is_file())

    def test_public_hides_key_fields(self):
        agent_store.upsert({"name": "demo", "api_key": "sk-x"})
        blob = json.dumps(agent_store.state_for("c1"), ensure_ascii=False)
        self.assertNotIn("sk-x", blob)
        self.assertNotIn('"_key"', blob)


class PolicyTests(unittest.TestCase):
    def test_only_streaming_text_can_chat(self):
        self.assertTrue(provider_policies.chat_allowed("openai-compatible"))
        self.assertTrue(provider_policies.chat_allowed("local-openai"))
        # 自定义同步 JSON 协议被拿去聊天必须明确不支持，不能假装可以
        self.assertFalse(provider_policies.chat_allowed("media-sync"))
        self.assertFalse(provider_policies.chat_allowed("media-async"))

    def test_unknown_policy_falls_back(self):
        row = provider_policies.get("no-such-policy")
        self.assertEqual(row["label"], provider_policies.POLICIES[
            provider_policies.DEFAULT_POLICY]["label"])

    def test_catalog_failure_never_success(self):
        for pid in provider_policies.ids():
            self.assertIn(provider_policies.catalog_rule(pid).get("on_failure"),
                          ("keep_last", "static_unverified", "deny_all"))


# ------------------------------------------------------------------ HTTP 门面

class ApiTests(Base):
    """门面层的契约：Key 只能进不能出、错误是 400 不是 500、旧路径一字不动。"""

    def setUp(self) -> None:
        super().setUp()
        from fastapi.testclient import TestClient
        from app.main import app
        # base_url 必须是回环：服务端的 Host 闸只认 127.0.0.1
        self.client = TestClient(app, base_url="http://127.0.0.1")

    def make(self, **over) -> dict:
        payload = {"id": "demo", "label": "演示云", "base": "https://api.demo.com",
                   "policy_id": "openai-compatible"}
        payload.update(over)
        res = self.client.post("/api/model-providers", json=payload)
        self.assertEqual(res.status_code, 200, res.text)
        return res.json()["provider"]

    def test_create_and_set_key_hides_secret(self):
        self.make()
        res = self.client.post("/api/model-providers/demo/key",
                               json={"key": "sk-demo-abcdef123"})
        self.assertEqual(res.status_code, 200, res.text)
        body = res.text
        self.assertNotIn("sk-demo-abcdef123", body)
        self.assertTrue(res.json()["provider"]["has_key"])
        listed = self.client.get("/api/model-providers").text
        self.assertNotIn("sk-demo-abcdef123", listed)

    def test_clear_key(self):
        self.make()
        self.client.post("/api/model-providers/demo/key", json={"key": "sk-demo-abcdef123"})
        res = self.client.post("/api/model-providers/demo/key", json={"key": "__clear__"})
        self.assertFalse(res.json()["provider"]["has_key"])

    def test_missing_key_field_is_400(self):
        self.make()
        res = self.client.post("/api/model-providers/demo/key", json={})
        self.assertEqual(res.status_code, 400)

    def test_model_endpoints(self):
        self.make()
        res = self.client.post("/api/model-providers/demo/models",
                               json={"name": "t2i", "capability": "image"})
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()["model"]["id"], "demo/t2i")
        listed = self.client.get("/api/model-providers/demo/models").json()
        self.assertEqual(len(listed["models"]), 1)
        res = self.client.delete("/api/model-providers/demo/models/t2i")
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(self.client.get("/api/model-providers/demo/models").json()["models"], [])

    def test_delete_provider_with_models_is_400(self):
        self.make()
        self.client.post("/api/model-providers/demo/models", json={"name": "t2i"})
        res = self.client.delete("/api/model-providers/demo")
        self.assertEqual(res.status_code, 400)
        self.assertIn("先删模型", res.json()["detail"])

    def test_delete_provider_cascade_query_removes_models(self):
        """`?cascade=1` 一次删连接 + 模型，并如实回报摘掉了几台。"""
        self.make()
        for name in ("t2i", "t2v"):
            self.assertEqual(self.client.post("/api/model-providers/demo/models",
                                              json={"name": name}).status_code, 200)
        res = self.client.delete("/api/model-providers/demo?cascade=1")
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()["removed_models"], 2)
        self.assertEqual(self.client.get("/api/model-providers/demo/models").status_code, 404)
        self.assertEqual(self.client.get("/api/model-providers").json()["providers"], [])
        # 连带的模型确实从目录里消失了，不是只把连接摘掉
        self.assertEqual(provider_store.models(), [])

    def test_validate_reports_cross_origin_as_400(self):
        res = self.client.post("/api/model-protocol/validate", json={
            "base": "https://api.demo.com",
            "protocol": {"version": 2,
                         "submit": {"method": "POST", "path": "https://evil.example/x",
                                    "pathMode": "origin", "body": {}},
                         "response": {"mode": "sync", "urls": "a"}}})
        self.assertEqual(res.status_code, 400)
        self.assertIn("不同源", res.json()["detail"])

    def test_validate_ok(self):
        res = self.client.post("/api/model-protocol/validate", json={
            "base": "https://api.demo.com",
            "protocol": model_protocol.presets()["rest-async"]})
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()["protocol"]["version"], 2)

    def test_preview_never_calls_network(self):
        self.make()
        res = self.client.post("/api/model-protocol/preview", json={
            "provider": "demo", "model": {"protocol": model_protocol.presets()["rest-async"]},
            "context": {"prompt": "猫"}})
        self.assertEqual(res.status_code, 200, res.text)
        self.assertTrue(res.json()["ok"])
        self.assertIn("/v1/generate", res.json()["request"]["url"])

    def test_policies_listed(self):
        res = self.client.get("/api/model-providers/policies")
        ids = [p["id"] for p in res.json()["policies"]]
        self.assertIn("openai-compatible", ids)
        self.assertIn("media-async", ids)

    def test_old_providers_contract_untouched(self):
        # 旧路径是画布用的「提示词模型下拉」，新表不能把它顶掉
        self.assertEqual(self.client.get("/api/providers").json(), {"providers": []})

    def test_vocab_covers_every_valid_value(self):
        """下拉选项必须来自真的校验表，不能是前端抄的一份。

        前端如果抄一份，后台加一个能力值就会出现「新值选不到」——而且不报错，
        只表现为某个型号永远建不出来。
        """
        res = self.client.get("/api/model-providers/vocab")
        self.assertEqual(res.status_code, 200, res.text)
        data = res.json()
        self.assertEqual(tuple(data["capabilities"]), provider_store.VALID_CAPABILITIES)
        self.assertEqual(tuple(data["billings"]), provider_store.VALID_BILLING)
        self.assertEqual(set(data["auth_modes"]), {"header", "query", "none"})

    def test_preview_body_is_exactly_what_gets_sent(self):
        """预览的 body 必须与生产渲染逐字一致。

        老实现另写了一套「把省略字段标成 ⟨省略⟩」的渲染，结果预览里出现了
        `"size": "⟨省略：变量没有值⟩"` —— 而生产时这个字段**根本不存在**。
        用户照着预览核对字段，核对的是一个不会被发出去的请求。
        这里钉住两件事：省略的字段不出现在 body 里；省略清单如实列出它们。
        """
        self.make()
        proto = {"version": 2,
                 "submit": {"method": "POST", "path": "/v1/generate", "pathMode": "append",
                            "headers": {}, "bodyMode": "json",
                            "body": {"prompt": "{{prompt}}",
                                     "size": "{{params.width}}x{{params.height}}"}},
                 "response": {"mode": "async", "taskId": "data.task_id",
                              "urls": "data.results[].url",
                              "status": {"path": "data.status", "success": ["succeeded"]}},
                 "poll": {"method": "GET", "path": "/v1/tasks/{{task_id}}"}}
        res = self.client.post("/api/model-protocol/preview", json={
            "provider": "demo", "model": {"protocol": proto},
            "context": {"prompt": "一只猫", "params": {"width": 1024}}})
        self.assertEqual(res.status_code, 200, res.text)
        data = res.json()
        body = data["request"]["json"]
        self.assertEqual(body, {"prompt": "一只猫"})
        self.assertNotIn("size", body)
        self.assertIn("size", data["omitted"])
        # 生产侧同一个函数渲染的结果必须一致（不能出现「预览一套、实际一套」）
        produced = model_protocol.build(
            {"base": "https://api.demo.com"}, {"protocol": proto},
            {"prompt": "一只猫", "params": {"width": 1024}}, "k")["json"]
        self.assertEqual(produced, body)

    def test_preview_lists_omitted_fields_in_notes(self):
        self.make()
        proto = {"version": 2,
                 "submit": {"method": "POST", "path": "/v1/x", "pathMode": "append",
                            "bodyMode": "json", "headers": {},
                            "body": {"seed": "{{params.seed}}"}},
                 "response": {"mode": "sync", "urls": "data[].url"}}
        res = self.client.post("/api/model-protocol/preview", json={
            "provider": "demo", "model": {"protocol": proto},
            "context": {"prompt": "猫", "params": {}}})
        notes = " ".join(res.json()["notes"])
        self.assertIn("seed", notes)

    def test_proxy_failure_says_proxy(self):
        """代理挂了不能说「请求失败：ProxyError」——用户看不出是环境问题还是地址填错。"""
        import httpx
        reason = model_protocol._transport_reason(httpx.ProxyError("boom"))
        self.assertIn("代理", reason)
        self.assertNotIn("ProxyError", reason)
        other = model_protocol._transport_reason(httpx.ConnectTimeout("slow"))
        self.assertIn("ConnectTimeout", other)


# --------------------------------------------------- 目录并集（4.20 的回归锁）

class CatalogTests(Base):
    """「模型接入」登记的模型必须在 /api/gen/models 里出现。

    4.19 之前这里是空的：三张表有界面、有协议、有凭据，但目录不并它，等于登记完
    画布里一个都看不到。这条断言就是那次「页面空转」的防回归锁。
    """

    PROTO = {"version": 2,
             "submit": {"path": "/v1/images", "method": "POST", "bodyMode": "json",
                        "body": {"prompt": "{{prompt}}"}},
             "response": {"mode": "sync", "urls": "data.urls"}}

    def _register(self, enabled: bool = True) -> None:
        provider_store.upsert_provider({
            "id": "demo", "label": "Demo 云", "base": "https://api.demo.com",
            "policy_id": provider_policies.DEFAULT_POLICY, "enabled": enabled,
            "auth": {"mode": "header", "header": "Authorization", "prefix": "Bearer "}})
        provider_store.upsert_model({
            "provider": "demo", "name": "t2i", "label": "Demo 文生图",
            "capability": "image", "billing": "free", "protocol": self.PROTO})

    def test_registered_model_lands_in_catalog(self):
        from app import gen_catalog
        self._register()
        rows = [m for m in gen_catalog.models() if m.get("id") == "demo/t2i"]
        self.assertEqual(len(rows), 1, "登记过的模型没进生成目录")
        row = rows[0]
        self.assertTrue(row.get("protocol_v2"), "目录条目缺 protocol_v2：执行侧认不出走哪条路")
        self.assertEqual(row.get("source_kind"), "external")
        self.assertEqual(row.get("provider"), "demo")
        # 没配 Key 时目录要如实说「还差配置」，别让用户以为能直接跑
        self.assertTrue(row.get("needs_config"))
        provider_store.set_key("demo", FAKE_KEY)
        again = [m for m in gen_catalog.models() if m.get("id") == "demo/t2i"][0]
        self.assertFalse(again.get("needs_config"))

    def test_disabled_provider_takes_models_offline(self):
        from app import gen_catalog
        self._register(enabled=False)
        self.assertEqual([m for m in gen_catalog.models() if m.get("id") == "demo/t2i"], [],
                         "连接停用后它的模型还在目录里")

    def test_disabled_model_stays_out_even_if_plugin_declares_it(self):
        """插件出厂声明不能把「连接里已停用」的型号补回目录。

        2026-12-04：zzai 图片只留三条（image 2.6 / midjourney / nano banana 2.1），
        在「模型接入」停用其余 13 条之后，画布菜单里仍是 15 条 —— 停用行不进
        registered，插件那条同名声明就把它补上来了。
        """
        from app import gen_catalog, vendor_catalog
        self._register()
        provider_store.upsert_model({"provider": "demo", "enabled": False}, "demo/t2i")
        original = vendor_catalog.plugin_models
        vendor_catalog.plugin_models = lambda: [{
            "id": "demo/t2i", "provider": "demo", "label": "Demo 文生图",
            "source_kind": "external", "params": {}, "enabled": True,
            "pinned": {"rev": "vendor-plugin:test", "source": "vendor-plugin"}}]
        gen_catalog.invalidate()
        try:
            ids = [m.get("id") for m in gen_catalog.models()]
            self.assertNotIn("demo/t2i", ids, "连接里停用的型号被插件声明补回了目录")
        finally:
            vendor_catalog.plugin_models = original
            gen_catalog.invalidate()

    def test_protocol_request_marks_route(self):
        from app import gen_api
        req = gen_api._protocol_request(
            {"id": "demo/t2i", "provider": "demo"},
            {"prompt": "一只猫", "params": {"size": "512x512"},
             "refs": {"images": ["a.png"]}})
        # 这个标记决定 tasks 走 model_protocol 还是 external_api，写错就静默走错路
        self.assertEqual(req["provider"], "protocol-v2")
        self.assertEqual(req["provider_id"], "demo")
        self.assertEqual(req["params"]["images"], ["a.png"])
        # **两个名字别合并**：`model` 是本地登记 id，执行侧靠它回查连接与协议；
        # `upstream_model` 才是发给厂商的名字。合并就把「查表」弄丢了 ——
        # 2026-12-09 用户实测：画布里选完一提交就报「模型已不在模型接入里」。
        self.assertEqual(req["params"]["model"], "demo/t2i")
        self.assertEqual(req["params"]["upstream_model"], "t2i")

    def test_upstream_model_prefers_declared_name(self):
        """目录声明了 `model`/`name` 就以它为准——名字里带斜杠的厂商（OpenRouter 系）
        不能按最后一段取，否则 `anthropic/claude-3` 会被截成 `claude-3`。"""
        from app import gen_api
        req = gen_api._protocol_request(
            {"id": "or/claude-3", "model": "anthropic/claude-3", "provider": "or"},
            {"prompt": "hi", "params": {}, "refs": {}})
        self.assertEqual(req["params"]["upstream_model"], "anthropic/claude-3")
        self.assertEqual(req["params"]["model"], "or/claude-3")

    def test_protocol_request_normalizes_refs(self):
        """协议 v2 的提示词以前原样透传：`@image#1:image.png` 会被字面发给上游。"""
        from app import gen_api
        req = gen_api._protocol_request(
            {"id": "demo/h3", "provider": "demo"},
            {"prompt": "主角按 @image#1:image.png 的形象还原",
             "params": {},
             "refs": {"images": ["/assets/input/a.png"],
                      "audios": [{"url": "/assets/input/b.mp3"}]}})
        self.assertEqual(req["prompt"], "主角按 <Picture 1> 的形象还原")
        self.assertEqual(req["params"]["images"], ["/assets/input/a.png"])
        self.assertEqual(req["params"]["audios"], ["/assets/input/b.mp3"])


class ProviderTaskCtxTests(Base):
    """执行侧：本地 id 用来查表，上游名用来拼请求体。

    2026-12-09 线上故障的防回归锁 —— 画布里选了「模型接入」已登记的型号，一点
    生成就报「模型 xxx 已不在「模型接入」里」。根因是提交请求把上游名塞进了
    `params.model`，执行侧拿它去 `provider_store.model_of()` 查表必然落空。
    """

    PROTO = {
        "version": 2,
        "submit": {"path": "/v1/videos", "method": "POST", "bodyMode": "json",
                   "body": {"model": "{{params.model}}", "prompt": "{{prompt}}",
                            "duration": "{{params.seconds}}"}},
        "response": {"mode": "async", "urls": "data.url", "taskId": "id"},
        "poll": {"path": "/v1/videos/{{task_id}}", "method": "GET"},
    }

    def _register(self) -> None:
        provider_store.upsert_provider({
            "id": "demo", "label": "Demo 云", "base": "https://api.demo.com",
            "policy_id": provider_policies.DEFAULT_POLICY,
            "auth": {"mode": "header", "header": "Authorization", "prefix": "Bearer "}})
        provider_store.upsert_model({
            "provider": "demo", "name": "seedance-x", "label": "Seedance X",
            "capability": "video", "protocol": self.PROTO})
        provider_store.set_key("demo", FAKE_KEY)

    def _run(self, request: dict) -> tuple[dict, list[dict]]:
        """跑一遍执行器，截住交给协议的 ctx 与状态更新。不发真请求。"""
        from app import tasks_provider
        seen: dict = {}
        updates: list = []

        def fake_run(provider, model, ctx, *, key="", on_progress=None, should_stop=None):
            seen["ctx"] = ctx
            seen["model_id"] = str(model.get("id"))
            return {"state": "succeeded", "mode": "text", "text": "ok"}

        with mock.patch.object(tasks_provider.model_protocol, "run", fake_run):
            tasks_provider.run("t1", request,
                               update=lambda _tid, **kw: updates.append(kw),
                               cancel_requested=lambda _tid: False)
        return seen, updates

    def test_local_id_and_upstream_name_both_resolve(self):
        self._register()
        # 新格式：本地 id 查表，上游名进 body
        seen, updates = self._run({
            "provider": "protocol-v2", "provider_id": "demo", "prompt": "猫",
            "params": {"model": "demo/seedance-x", "upstream_model": "seedance-x",
                       "values": {"seconds": "5"}}})
        self.assertEqual(seen["ctx"]["params"]["model"], "seedance-x")
        self.assertEqual(updates[0]["workflow_name"], "demo/seedance-x")

    def test_old_request_with_only_upstream_name_still_runs(self):
        """老任务里存的是上游名（没有 `<provider>/` 前缀）：按 name 在同一连接里回找。

        不回找的后果是「早就登记过的模型，重跑一次被判成已删除」。
        """
        self._register()
        seen, updates = self._run({
            "provider": "protocol-v2", "provider_id": "demo", "prompt": "猫",
            "params": {"model": "seedance-x", "values": {}}})
        self.assertEqual(seen["ctx"]["params"]["model"], "seedance-x")
        # 认路一律回到登记行的 id：审计与下一次重跑不会拿上游名当主键
        self.assertEqual(seen["model_id"], "demo/seedance-x")
        self.assertEqual(updates[0]["workflow_name"], "demo/seedance-x")

    def test_unregistered_model_says_what_to_do(self):
        """插件候选还没勾选就提交：文案要指向「模型接入」的勾选，不是「可能被删了」。"""
        self._register()
        from app import tasks_provider
        with self.assertRaises(RuntimeError) as ctx:
            tasks_provider.run("t1", {
                "provider": "protocol-v2", "provider_id": "demo", "prompt": "猫",
                "params": {"model": "demo/seedream-y", "values": {}}},
                update=lambda *_a, **_k: None,
                cancel_requested=lambda _tid: False)
        self.assertIn("模型接入", str(ctx.exception))
        self.assertIn("勾选", str(ctx.exception))


# ------------------------------------------------------------------ MCP 服务

class McpServerTests(Base):
    """本项目当 MCP **服务器**：开关、令牌、只读过滤、JSON-RPC 外壳。

    方向别搞反：这里测的不是「登记别人的 MCP 服务」，而是「外面的 AI 连进来
    操作画布」。工具表来自 `scripts/listening_bridge.py`（stdio 模式也用它），
    所以这里只验「过滤与外壳」，不重复验每个工具怎么打 REST——那是 e2e c130 的事。
    """

    def test_defaults_on_and_writable(self):
        """默认是**开着**的（2026-11-26 用户拍板）。

        安全面不靠这两个开关兜底：端点只听回环、令牌必填、写操作由前端交互审批
        （agent_approval.py：拒绝 / 允许一次 / 本会话允许）。所以「装完即开」
        不会变成任何人在局域网里都能操作画布。
        """
        cfg = mcp_server.view()
        self.assertTrue(cfg["enabled"], "默认打开：连进来就能用，不用先进设置开开关")
        self.assertFalse(cfg["read_only"], "默认不是只读：写工具可见，真操作由审批拦")
        self.assertFalse(cfg["allow_lan"], "默认只听本机")
        self.assertTrue(cfg["token"].startswith(mcp_server.TOKEN_PREFIX))
        self.assertIn("•", cfg["token"], "视图里的令牌要遮蔽")
        self.assertNotIn(mcp_server.token_plain(), cfg["token"])
        # 读一次就该落盘：不然界面刷新后令牌又变了
        self.assertTrue(mcp_server.path().is_file())
        self.assertEqual(mcp_server.view()["updated_at"], mcp_server.view()["updated_at"])

    def test_update_switch_and_unknown_keys(self):
        cfg = mcp_server.update({"enabled": True, "read_only": False, "note": "忽略我"})
        self.assertTrue(cfg["enabled"])
        self.assertFalse(cfg["read_only"])
        self.assertNotIn("note", mcp_server.view())
        with self.assertRaises(mcp_server.ConfigError):
            mcp_server.update({"enabled": "maybe"})
        # 布尔字符串照收（前端有时传 "false"）
        self.assertFalse(mcp_server.update({"enabled": "false"})["enabled"])

    def test_tools_hide_writes_when_read_only(self):
        names = {row["name"] for row in mcp_server.tool_rows(True)}
        self.assertIn("canvases_list", names)
        self.assertIn("canvas_get", names)
        for write in ("node_add", "node_patch", "node_connect", "canvas_create",
                      "generation_submit", "task_cancel"):
            self.assertNotIn(write, names, f"只读模式不该放出 {write}")
        full = {row["name"]: row for row in mcp_server.tool_rows(False)}
        self.assertIn("node_add", full)
        self.assertTrue(full["node_add"]["write"])
        self.assertFalse(full["canvas_get"]["write"])
        # 视图跟着 read_only 走
        mcp_server.update({"read_only": True})
        self.assertEqual(mcp_server.view()["tool_count"], len(names))

    def test_authorize_matrix(self):
        token = mcp_server.token_plain()
        # 关掉开关：谁说都不行（默认是开的，所以这里显式关一次）
        mcp_server.update({"enabled": False})
        ok, reason, _ = mcp_server.authorize(f"Bearer {token}", "", "", "127.0.0.1")
        self.assertEqual((ok, reason), (False, "disabled"))
        mcp_server.update({"enabled": True})
        self.assertTrue(mcp_server.authorize(f"Bearer {token}", "", "", "127.0.0.1")[0])
        # 三种带令牌的方式都收（客户端能配的东西不一样）
        self.assertTrue(mcp_server.authorize("", token, "", "127.0.0.1")[0])
        self.assertTrue(mcp_server.authorize("", "", token, "127.0.0.1")[0])
        # 缺 / 错
        self.assertEqual(mcp_server.authorize("", "", "", "127.0.0.1")[1], "unauthorized")
        self.assertEqual(mcp_server.authorize("Bearer wrong", "", "", "127.0.0.1")[1],
                         "unauthorized")
        # 来源：局域网默认拦住，打开 allow_lan 才放
        ok, reason, detail = mcp_server.authorize(f"Bearer {token}", "", "", "192.168.1.9")
        self.assertEqual((ok, reason), (False, "forbidden"))
        self.assertIn("局域网", detail)
        mcp_server.update({"allow_lan": True})
        self.assertTrue(mcp_server.authorize(f"Bearer {token}", "", "", "192.168.1.9")[0])
        # 开了局域网也照样要令牌
        self.assertEqual(mcp_server.authorize("", "", "", "192.168.1.9")[1], "unauthorized")

    def test_rotate_invalidates_old_token(self):
        mcp_server.update({"enabled": True})
        old = mcp_server.token_plain()
        new = mcp_server.rotate()
        self.assertNotEqual(old, new)
        self.assertFalse(mcp_server.authorize(f"Bearer {old}", "", "", "127.0.0.1")[0])
        self.assertTrue(mcp_server.authorize(f"Bearer {new}", "", "", "127.0.0.1")[0])

    def test_initialize_echoes_known_protocol(self):
        msg = {"jsonrpc": "2.0", "id": 7, "method": "initialize",
               "params": {"protocolVersion": "2025-03-26"}}
        out = mcp_server.handle(msg)
        self.assertEqual(out["id"], 7)
        self.assertEqual(out["result"]["protocolVersion"], "2025-03-26")
        self.assertIn("tools", out["result"]["capabilities"])
        self.assertEqual(out["result"]["serverInfo"]["name"], mcp_server.SERVER_NAME)
        # 不认识的版本回最新版，由客户端决定要不要继续
        odd = mcp_server.handle({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                                 "params": {"protocolVersion": "1999-01-01"}})
        self.assertEqual(odd["result"]["protocolVersion"], mcp_server.PROTOCOLS[0])

    def test_notifications_and_unknown_method(self):
        self.assertIsNone(mcp_server.handle(
            {"jsonrpc": "2.0", "method": "notifications/initialized"}))
        self.assertIsNone(mcp_server.handle(
            {"jsonrpc": "2.0", "method": "notifications/cancelled",
             "params": {"requestId": 1}}))
        ping = mcp_server.handle({"jsonrpc": "2.0", "id": 2, "method": "ping"})
        self.assertEqual(ping["result"], {})
        bad = mcp_server.handle({"jsonrpc": "2.0", "id": 3, "method": "tools/delete"})
        self.assertEqual(bad["error"]["code"], -32601)
        not_obj = mcp_server.handle(["nope"])
        self.assertEqual(not_obj["error"]["code"], -32600)

    def test_write_tool_rejected_in_read_only(self):
        mcp_server.update({"enabled": True, "read_only": True})
        out = mcp_server.handle({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                                 "params": {"name": "node_add",
                                            "arguments": {"canvas_id": "x", "type": "prompt"}}})
        # 只读模式下写工具连清单都不出现，所以这里是「没有这个工具」而不是「被拒绝」
        self.assertTrue(out["result"]["isError"])
        self.assertIn("没有这个工具", out["result"]["content"][0]["text"])
        # 关掉只读后，同样的调用会走到「只读拒绝」分支之外（这里没有真画布，报错也算走通）
        mcp_server.update({"read_only": False})
        self.assertIn("node_add", {r["name"] for r in mcp_server.tool_rows()})

    def test_unknown_tool_is_error_result(self):
        mcp_server.update({"enabled": True})
        out = mcp_server.handle({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                                 "params": {"name": "canvas_nuke", "arguments": {}}})
        self.assertTrue(out["result"]["isError"])
        self.assertIn("没有这个工具", out["result"]["content"][0]["text"])
        missing = mcp_server.handle({"jsonrpc": "2.0", "id": 2, "method": "tools/call",
                                     "params": {"arguments": {}}})
        self.assertEqual(missing["error"]["code"], -32602)

    def test_stats_recorded(self):
        mcp_server.update({"enabled": True})
        mcp_server.handle({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                           "params": {"name": "canvas_nuke", "arguments": {}}}, client="1.2.3.4")
        mcp_server.flush()
        stats = mcp_server.view()["stats"]
        self.assertEqual(stats["calls"], 1)
        self.assertEqual(stats["errors"], 1)
        self.assertEqual(stats["last_tool"], "canvas_nuke")
        self.assertEqual(stats["last_client"], "1.2.3.4")

    def test_selfcheck_follows_switch(self):
        # 默认开着，所以要显式关一次才测得到「关」的那一支
        mcp_server.update({"enabled": False})
        off = mcp_server.selfcheck()
        self.assertFalse(off["ok"])
        self.assertIn("开关", off["detail"])
        mcp_server.update({"enabled": True})
        on = mcp_server.selfcheck()
        self.assertTrue(on["ok"], on["detail"])
        self.assertGreater(on["tools"], 0)
        self.assertGreater(on["write_tools"], 0, "默认不是只读，写工具要如实计入")
        # 切到只读：写工具从自检里消失，detail 也说明
        mcp_server.update({"read_only": True})
        ro = mcp_server.selfcheck()
        self.assertEqual(ro["write_tools"], 0, "只读模式下不该报可写工具")
        self.assertIn("只读", ro["detail"])


class ThreadTests(Base):
    """会话线程：一个画布多条对话，互不覆盖。

    这里最容易出的错不是「新建不成功」，而是**保存落在错的线程上**——
    用户切到第 2 条对话，旧的那条被新消息覆盖，历史直接丢。
    """

    def test_new_canvas_has_one_thread(self):
        # 列表接口纯读，不再预建空线程；第一次发消息才建（见 agent_threads.list_threads）
        box = agent_threads.list_threads("cnv-a", "ag-1")
        self.assertEqual(box["threads"], [])
        self.assertEqual(box["current"], "")
        agent_threads.save_messages("cnv-a", "ag-1",
                                    [{"role": "user", "content": "第一批"}], "")
        box = agent_threads.list_threads("cnv-a", "ag-1")
        self.assertEqual(len(box["threads"]), 1)
        self.assertEqual(box["current"], box["threads"][0]["id"])

    def test_threads_are_isolated(self):
        agent_threads.save_messages("cnv-a", "ag-1",
                                    [{"role": "user", "content": "第一批"}], "")
        first = agent_threads.current_id("cnv-a", "ag-1")
        made = agent_threads.create("cnv-a", "ag-1", "第二批")
        second = made["current"]
        self.assertNotEqual(first, second)
        agent_threads.save_messages("cnv-a", "ag-1", [{"role": "user", "content": "第二批"}], second)
        # 第二条写完之后，第一条必须原样还在
        self.assertEqual(agent_threads.load_messages("cnv-a", "ag-1", first)[0]["content"], "第一批")
        self.assertEqual(agent_threads.load_messages("cnv-a", "ag-1", second)[0]["content"], "第二批")

    def test_steps_keep_args_and_result(self):
        """步骤的入参与结果要落盘：只剩一句「我先读一下…」，下一轮只能重读。"""
        agent_threads.save_messages("cnv-a", "ag-1", [{
            "role": "assistant", "content": "我先读一下画布概况。",
            "steps": [{"tool": "node.get", "brief": "读取节点", "status": "done",
                       "args": {"node_id": "H3-C01"}, "result": {"prompt": "凤冠女子"}}],
        }], "")
        tid = agent_threads.current_id("cnv-a", "ag-1")
        step = agent_threads.load_messages("cnv-a", "ag-1", tid)[0]["steps"][0]
        self.assertIn("H3-C01", step["args"])
        self.assertIn("凤冠女子", step["result"])

    def test_switch_and_delete(self):
        agent_threads.list_threads("cnv-a", "ag-1")
        made = agent_threads.create("cnv-a", "ag-1", "临时")
        tid = made["current"]
        agent_threads.switch("cnv-a", "ag-1", tid)
        self.assertEqual(agent_threads.list_threads("cnv-a", "ag-1")["current"], tid)
        agent_threads.delete("cnv-a", "ag-1", tid)
        box = agent_threads.list_threads("cnv-a", "ag-1")
        self.assertNotIn(tid, [t["id"] for t in box["threads"]])
        self.assertTrue(box["current"], "删掉当前线程后必须落回另一条，不能没有当前线程")

    def test_legacy_session_migrates(self):
        """老数据只有 sessions：第一次访问要搬进线程，不能直接看不到。"""
        agent_store.mutate(lambda data: data["sessions"].update(
            {"cnv-old::ag-1": [{"role": "user", "content": "很久以前的对话"}]}))
        box = agent_threads.list_threads("cnv-old", "ag-1")
        self.assertEqual(len(box["threads"]), 1)
        self.assertEqual(box["threads"][0]["count"], 1)
        self.assertIn("很久以前", box["threads"][0]["title"])
        self.assertNotIn("cnv-old::ag-1", agent_store.read()["sessions"], "迁移后不该留两份")

    def test_title_follows_first_message(self):
        tid = agent_threads.list_threads("cnv-a", "ag-1")["current"]
        agent_threads.save_messages("cnv-a", "ag-1", [
            {"role": "user", "content": "把书店那个镜头改成夜景"}], tid)
        row = agent_threads.list_threads("cnv-a", "ag-1")["threads"][0]
        self.assertIn("书店", row["title"])

    def test_overview_groups_by_canvas(self):
        """任务台左栏：跨画布汇总，按画布分组，空会话不占位。

        这里最容易错的两处：把空线程也列出来（侧栏一屏「新会话」），
        以及分组顺序不按活跃时间（用户最近干的那摊事被压到底下）。
        """
        first = agent_threads.list_threads("cnv-a", "ag-1")["current"]
        agent_threads.save_messages("cnv-a", "ag-1", [
            {"role": "user", "content": "第一批分镜"}], first)
        made = agent_threads.create("cnv-b", "ag-1", "")
        agent_threads.save_messages("cnv-b", "ag-1", [
            {"role": "user", "content": "另一块画布的事"}], made["current"])

        box = agent_threads.overview()
        ids = [group["canvas_id"] for group in box["groups"]]
        self.assertIn("cnv-a", ids)
        self.assertIn("cnv-b", ids)
        stamps = [group["updated_at"] for group in box["groups"]]
        self.assertEqual(stamps, sorted(stamps, reverse=True), "分组要按最近活跃排，不是按建画布顺序")
        self.assertGreaterEqual(box["total"], 2)
        for group in box["groups"]:
            self.assertTrue(group["threads"], group)
            for thread in group["threads"]:
                self.assertGreater(thread["count"], 0, thread)
        # 分组里只留最近几条：侧栏是导航，不是台账
        self.assertLessEqual(len(agent_threads.overview(max_groups=1)["groups"]), 1)

    def test_overview_skips_empty_drafts(self):
        agent_threads.create("cnv-empty", "ag-1", "")     # 新建但一句没说
        agent_threads.create("cnv-empty", "ag-1", "")
        box = agent_threads.overview()
        self.assertNotIn("cnv-empty", [group["canvas_id"] for group in box["groups"]])


class EventLogTests(Base):
    def test_records_and_filters(self):
        agent_events.record("info", "tool.done", "建节点完成", canvas_id="cnv-a", tool="node_create", ms=12)
        agent_events.record("error", "tool.error", "生成失败", canvas_id="cnv-a", tool="node_generate")
        agent_events.record("info", "chat.done", "别的画布", canvas_id="cnv-b")
        rows = agent_events.list_events(canvas_id="cnv-a")
        self.assertEqual(len(rows["events"]), 2)
        self.assertEqual(rows["counts"]["error"], 1)
        only_error = agent_events.list_events(canvas_id="cnv-a", level="error")
        self.assertEqual(len(only_error["events"]), 1)
        self.assertEqual(only_error["events"][0]["tool"], "node_generate")
        self.assertEqual(only_error["events"][0]["text"], "生成失败")

    def test_newest_first_and_clear(self):
        for i in range(3):
            agent_events.record("info", "note", f"第{i}条", canvas_id="cnv-a")
        rows = agent_events.list_events(canvas_id="cnv-a")["events"]
        self.assertEqual(rows[0]["text"], "第2条")
        self.assertEqual(agent_events.clear("cnv-a"), 3)
        self.assertEqual(agent_events.list_events(canvas_id="cnv-a")["events"], [])


# ------------------------------------------------------- 厂商预设 + 新建连接向导

class BuiltinVendorTableTests(Base):
    """内置厂商表只放「AI 助手默认要连」的三家对话厂商（2026-12-11 晚口径）。

    当天早些时候那条「内置表必须为空」防的是「一堆用不上的预设摆在新建连接里」；
    用户随后的口径是「AI 助手默认集成智谱 / MiniMax / DeepSeek」——判断标准从
    「一家都不摆」变成「**只摆助手用得上的对话厂商**」。四件事必须同时成立：

      ① 随包发布的 `workflows/_spec/vendors.json` 恰好是 glm / minimax / deepseek
         三条，且都能对话（`serves_chat`）；
      ② 接口只把这三条标成 `builtin`，多一条就是有人又往里塞预设了；
      ③ 原 12 条不删不丢，整份存在 `vendors.builtin-archive.json`，且仍能被
         `clean_vendor` 吃下 —— 存档不能变成读不回来的死数据；
      ④ 助手卡片里三家都在，且都挂得上「OpenAI 接口」（有 http 地址与对话预设型号），
         否则「默认集成」只是数据在、用户点不到。
    """

    BUILTIN_IDS = ["glm", "minimax", "deepseek"]

    def setUp(self) -> None:
        super().setUp()
        from fastapi.testclient import TestClient
        from app.main import app
        self.client = TestClient(app, base_url="http://127.0.0.1")

    def test_shipped_table_holds_only_the_assistant_vendors(self):
        raw = json.loads((ROOT / "workflows/_spec/vendors.json").read_text(encoding="utf-8"))
        self.assertEqual([row.get("id") for row in raw["vendors"]], self.BUILTIN_IDS,
                         "内置表只许放 AI 助手默认的三家对话厂商")
        self.assertIn("插件", raw["note"], "说明得指向插件，别把人引去改内置文件")
        for item in raw["vendors"]:
            vendor, error = vendor_catalog.clean_vendor(item)
            self.assertIsNotNone(vendor, f"内置条目已不合规：{error}")
            from app import agent_vendors
            self.assertTrue(agent_vendors.serves_chat(vendor),
                            vendor["id"] + " 不能对话，摆在助手厂商卡里等于死路")
            self.assertEqual(vendor["auth"]["prefix"], "Bearer ")
            self.assertTrue(vendor["console"].startswith("http"),
                            vendor["id"] + " 没给 Key 页地址：用户拿到卡也不知道去哪开通")
            self.assertTrue([m for m in vendor["models"] if m["capability"] == "text"],
                            vendor["id"] + " 没有对话型号候选")

    def test_archive_keeps_old_rows(self):
        archive = json.loads((ROOT / "workflows/_spec/vendors.builtin-archive.json")
                             .read_text(encoding="utf-8"))
        self.assertEqual(len(archive["vendors"]), 12, "存档缺条目：要恢复某一家就靠它")
        for item in archive["vendors"]:
            vendor, error = vendor_catalog.clean_vendor(item)
            self.assertIsNotNone(vendor, f"存档条目已不合规：{error}")

    def test_api_marks_only_those_three_as_builtin(self):
        res = self.client.get("/api/model-providers/vendors")
        self.assertEqual(res.status_code, 200, res.text)
        body = res.json()
        self.assertEqual(body["errors"], [], "内置配置自己有错，先修配置")
        self.assertEqual(body["path"], "workflows/_spec/vendors.json",
                         "随包那份要按仓库相对路径回报（界面提示会引用它）")
        builtin = [row["id"] for row in body["vendors"] if row.get("source") == "builtin"]
        self.assertEqual(builtin, self.BUILTIN_IDS,
                         "内置表的条目被换过：助手默认就那三家，别的一条都不许进")

    def test_agent_cards_offer_those_three_by_default(self):
        """不装任何插件，助手表单也得能选到这三家、并且有地址与型号。"""
        from app import agent_vendors
        cards = {card["id"]: card for card in agent_vendors.catalog()["vendors"]}
        for vid in self.BUILTIN_IDS:
            card = cards.get(vid)
            self.assertIsNotNone(card, "助手厂商卡里没有 " + vid)
            api = [m for m in card["modes"] if m["mode"] == "openai"]
            self.assertTrue(api, vid + " 没有 OpenAI 接口接法")
            self.assertTrue(str(api[0]["base_url"]).startswith("http"),
                            vid + " 的接口接法没有地址")
            self.assertTrue(api[0]["models"], vid + " 的接口接法没有对话预设型号")


class VendorWizardTests(Base):
    """厂商预设（`workflows/_spec/vendors.json`）与向导的三条边界。

    这一层最容易出的事不是「点不到」，而是**界面在说谎**：
      - 内置候选被渲染成「厂商目录已验证」；
      - 型号名被小写化后发给上游（`Image 2.5 Sunburst` → 404）；
      - 同一家建第二份连接时静默改 id，用户不知道自己改的是哪条。
    用例按这三条锁，不锁样式。
    """

    def setUp(self) -> None:
        super().setUp()
        from fastapi.testclient import TestClient
        from app.main import app
        self.client = TestClient(app, base_url="http://127.0.0.1")
        # 随包内置表只放助手默认那三家（见 BuiltinVendorTableTests），含邀请链接与
        # 生图 / 视频预设的 12 家整份存在留档里。
        # 这一组验的是「预设 → 连接」这条链路，所以把存档里的原 12 家装进一份临时
        # vendors.json，靠 spec_path 指过去：既不依赖仓库内置数据，也不必先装插件。
        self._seed_vendors()

    def _seed_vendors(self) -> None:
        from app import vendor_catalog
        tmp = Path(tempfile.mkdtemp(prefix="wizard_vendors_"))
        self.addCleanup(shutil.rmtree, tmp, True)
        spec = tmp / "_spec"
        spec.mkdir(parents=True)
        archive = ROOT / "workflows/_spec/vendors.builtin-archive.json"
        shutil.copyfile(archive, spec / "vendors.json")
        patcher = mock.patch.object(vendor_catalog, "spec_path",
                                    lambda: spec / "vendors.json")
        patcher.start()
        self.addCleanup(patcher.stop)
        vendor_catalog._CACHE.clear()

    def vendors(self) -> dict:
        res = self.client.get("/api/model-providers/vendors")
        self.assertEqual(res.status_code, 200, res.text)
        return res.json()

    def test_vendor_table_comes_from_config(self):
        """解析口径：条目里的站点 / 认证 / 策略 / 邀请链接全来自配置文件。

        `setUp` 把这组用例指向存档那份临时 vendors.json（随包那份只有助手三家），
        所以这里验的是「配置怎么读」，而不是「随包带了哪几家」。
        """
        data = self.vendors()
        self.assertGreaterEqual(data["spec_version"], 1)
        # 这份临时表在仓库外，绝对路径如实回报；随包那份的相对路径由
        # BuiltinVendorTableTests 断言。
        self.assertTrue(data["path"].endswith("_spec/vendors.json"), data["path"])
        self.assertEqual(data["errors"], [], "内置配置自己有错，先修配置")
        ids = [v["id"] for v in data["vendors"]]
        self.assertIn("a2afans", ids)
        for v in data["vendors"]:
            self.assertTrue(v["sites"], v["id"])
            for site in v["sites"]:
                self.assertTrue(site["base"].startswith(("http://", "https://")), site)
            self.assertIn(v["policy_id"], provider_policies.ids())
            self.assertTrue(v["label"] and v["abbr"], v["id"])
        # 邀请链接属于配置：换一条推广链接只改 JSON，不该动代码
        a2 = [v for v in data["vendors"] if v["id"] == "a2afans"][0]
        self.assertIn("a2afans.cn", a2["console"])
        self.assertTrue(a2["models"], "a2afans 的预设型号丢了")
        self.assertEqual(a2["models"][0]["capability_label"], "图片")
        # 推广参数拼在 console 上（不新开字段）：新用户点「前往厂商控制台」就带上归属
        ta = [v for v in data["vendors"] if v["id"] == "toapis"][0]
        self.assertIn("aff=Pr2U", ta["console"], "ToAPIs 的邀请链接丢了（或变了）")
        self.assertTrue(ta["console"].startswith("https://"), ta["console"])

    def test_bad_vendor_row_is_skipped_with_reason(self):
        vendor, error = vendor_catalog.clean_vendor({"id": "no-site", "label": "没地址"})
        self.assertIsNone(vendor)
        self.assertIn("sites", error)
        vendor, error = vendor_catalog.clean_vendor({
            "id": "bad-policy", "policy_id": "nope", "sites": [{"base": "https://a.example.com"}]})
        self.assertIsNone(vendor)
        self.assertIn("policy_id", error)
        # 合法的一条必须能过：地址末尾斜杠会被吃掉，缺认证按 Authorization: Bearer
        vendor, error = vendor_catalog.clean_vendor({
            "id": "ok-one", "sites": [{"base": "https://a.example.com/v1/"}]})
        self.assertEqual(error, "")
        self.assertEqual(vendor["sites"][0]["base"], "https://a.example.com/v1")
        self.assertEqual(vendor["auth"]["header"], "Authorization")

    def test_capability_classifier_has_one_implementation(self):
        """弹窗里的分类必须与落盘后的分类一致（曾经两边各一份词表）。

        分类来源只剩数据：上游端点 → 连接领域 → 策略分组；型号名不参与。所以这里
        断言「同一份声明，两个入口给同一个答案」，而不是「同一个名字各猜一次」。
        """
        ends = ("openai-video",)
        self.assertEqual(
            provider_wizard.guess_capability("seedance-2", "openai-compatible", ends), "video")
        self.assertEqual(
            vendor_catalog.classify_one("seedance-2", endpoints=ends)["capability"], "video")
        # 没有声明就按策略分组兜底：对话组 → text，不是 image
        self.assertEqual(provider_wizard.guess_capability("qqq-unnamed", "openai-compatible"), "text")

    def test_commit_uses_vendor_id_and_keeps_model_case(self):
        res = self.client.post("/api/provider-wizard/commit", json={
            "vendor_id": "a2afans", "key": FAKE_KEY,
            "models": [{"name": "Image 2.5 Sunburst", "label": "Image 2.5", "capability": "image"}],
        })
        self.assertEqual(res.status_code, 200, res.text)
        self.assertNotIn(FAKE_KEY, res.text, "响应里出现了明文 Key")
        provider = provider_store.provider_of("a2afans")
        self.assertEqual(provider["base"], "https://openapi.a2afans.cn/api/v1")
        # domains 来源有两份：随包插件预设 image/video（启用时覆盖）与存档表
        # image/text（插件被前序用例停用时）。验的是「预设领域带过来了」，
        # 不锁死哪一份赢——锁死会随用例顺序红绿横跳。
        self.assertIn(provider["domains"], (["image", "video"], ["image", "text"]),
                      "预设的领域没带过来")
        model = provider_store.model_of("a2afans/image-2.5-sunburst")
        self.assertIsNotNone(model)
        self.assertEqual(model["name"], "Image 2.5 Sunburst", "型号名被改成小写了，上游会 404")
        self.assertIn("Image 2.5 Sunburst",
                      json.dumps(model["protocol"], ensure_ascii=False),
                      "协议里烤的必须是真实型号名")
        # 预设型号 ≠ 已验证权限
        catalog = provider_store.catalog_of("a2afans")
        self.assertEqual(catalog["source"], "static_unverified")
        self.assertTrue(catalog["warning"])

    def test_second_connection_for_same_vendor_is_409(self):
        payload = {"vendor_id": "deepseek", "key": FAKE_KEY,
                   "models": [{"name": "deepseek-chat"}]}
        first = self.client.post("/api/provider-wizard/commit", json=payload)
        self.assertEqual(first.status_code, 200, first.text)
        again = self.client.post("/api/provider-wizard/commit", json=payload)
        self.assertEqual(again.status_code, 409, again.text)
        self.assertIn("已经有一份连接", again.json()["detail"])
        self.assertEqual(len([p for p in provider_store.providers() if p["id"] == "deepseek"]), 1)

    def test_catalog_source_is_remote_only_after_a_real_fetch(self):
        res = self.client.post("/api/provider-wizard/commit", json={
            "vendor_id": "siliconflow", "key": FAKE_KEY, "catalog_source": "remote",
            "catalog": [{"name": "Qwen/Qwen3-8B"}],
            "models": [{"name": "Qwen/Qwen3-8B", "capability": "text"}],
        })
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(provider_store.catalog_of("siliconflow")["source"], "remote")
        self.assertEqual(provider_store.model_of("siliconflow/qwen-qwen3-8b")["name"], "Qwen/Qwen3-8B")

    def test_wizard_records_full_catalog_when_list_is_capped_at_200(self):
        """列表只展示前 200 个，但目录记录必须是厂商全集。

        2026-12-29 实测：新建连接时只把前 200 个写进目录并标成已验证，
        手填的第 201+ 个型号加完立刻被判「目录里已消失」（失效 3 个）。
        """
        names = ["m-%03d" % i for i in range(205)] + ["seedream-v5.5-i2i"]

        def fake_probe(draft, path, method, key):
            return {"ok": True, "status": 200, "latency_ms": 1, "models": names}

        with mock.patch.object(provider_wizard.model_protocol, "probe", side_effect=fake_probe):
            res = self.client.post("/api/provider-wizard/catalog", json={
                "vendor_id": "siliconflow", "key": FAKE_KEY})
        self.assertEqual(res.status_code, 200, res.text)
        body = res.json()
        self.assertEqual(body["count"], 200, "界面列表仍只展示前 200 个")
        self.assertTrue(body["truncated"])
        self.assertEqual(body["all_names"], names, "全集要随响应回传，提交时才能记完整")
        done = self.client.post("/api/provider-wizard/commit", json={
            "vendor_id": "siliconflow", "key": FAKE_KEY, "catalog_source": "remote",
            "catalog": [{"name": n} for n in body["all_names"]],
            "models": [{"name": "seedream-v5.5-i2i", "capability": "image"}],
        })
        self.assertEqual(done.status_code, 200, done.text)
        cat = provider_store.catalog_of("siliconflow")
        self.assertEqual(len(cat["models"]), len(names), "目录记录被截到 200 个了")
        self.assertIn("seedream-v5.5-i2i", cat["models"])

    def test_wizard_catalog_puts_declared_models_first(self):
        """550 个型号里 500 多个没声明：有声明用途的必须排最前，不被返回顺序挤掉。"""
        names = ["other-v9.9"] + ["m-%03d" % i for i in range(205)] + ["deepseek-v4-pro"]

        def fake_probe(draft, path, method, key):
            return {"ok": True, "status": 200, "latency_ms": 1, "models": names}

        declared = {"deepseek-v4-pro": {"name": "deepseek-v4-pro", "capability": "text"}}
        with mock.patch.object(provider_wizard.model_protocol, "probe", side_effect=fake_probe), \
                mock.patch.object(provider_wizard.vendor_catalog, "declared_models",
                                  return_value=declared):
            res = self.client.post("/api/provider-wizard/catalog", json={
                "vendor_id": "deepseek", "key": FAKE_KEY})
        self.assertEqual(res.status_code, 200, res.text)
        body = res.json()
        self.assertEqual(body["count"], 200, "列表仍只展示 200 个")
        self.assertEqual(body["total"], len(names))
        self.assertEqual(body["all_names"], names, "全集要原样回传")
        self.assertEqual(body["models"][0]["name"], "deepseek-v4-pro",
                         "声明过的型号排最前（既在原始清单末尾，版本号也比 other-v9.9 低）")
        self.assertTrue(body["models"][0].get("declared"))

    def test_catalog_reuses_saved_agent_key(self):
        """设置 →「AI 助手」的「拉取模型」：前端拿不到明文 Key，只传 agent_id。

        2026-11-28 用户口径「之前的拉模型也需要」。这条端口本来就是只读探测，
        这里钉住三件事：① 缺 Key 时按 id 取一次服务端已存的值（否则存过 Key 的
        助手永远 401）；② 地址也能从助手补；③ 明文 Key 既不出现在响应里，
        也不会顺手把 providers.json 写脏（草稿不落盘）。
        """
        agent = agent_store.upsert({
            "name": "DS-flash", "base_url": "https://api.deepseek.com/v1",
            "api_key": FAKE_KEY, "models": ["deepseek-chat"], "enabled": True})
        before = json.dumps(provider_store.providers(), ensure_ascii=False)
        seen: dict = {}

        def fake_probe(draft, path, method, key):
            seen["key"] = key
            seen["base"] = draft.get("base")
            seen["path"] = path
            return {"ok": True, "status": 200, "latency_ms": 1,
                    "models": ["deepseek-chat", "deepseek-reasoner"]}

        with mock.patch.object(provider_wizard.model_protocol, "probe",
                               side_effect=fake_probe):
            res = self.client.post("/api/provider-wizard/catalog",
                                   json={"agent_id": agent["id"]})
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(seen["key"], FAKE_KEY, "没复用服务端已存的 Key")
        self.assertEqual(seen["base"], "https://api.deepseek.com/v1", "地址没从助手补上")
        self.assertEqual(seen["path"], "/models", "拉清单只能打只读的 /models")
        body = res.json()
        self.assertTrue(body["ok"])
        self.assertEqual(body["count"], 2)
        self.assertTrue(all("uses" in row for row in body["models"]), "型号缺用途标注")
        self.assertNotIn(FAKE_KEY, res.text, "响应里出现了明文 Key")
        self.assertEqual(json.dumps(provider_store.providers(), ensure_ascii=False), before,
                         "只读探测写脏了 providers.json")

    def test_model_rows_dedupe_case_insensitively(self):
        rows = provider_wizard._model_rows(
            {"models": [{"name": "Image 2"}, {"name": "image 2"}]}, "openai-compatible")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["real"], "Image 2")

    def test_vendor_needs_key_and_at_least_one_model(self):
        no_model = self.client.post("/api/provider-wizard/commit",
                                    json={"vendor_id": "moonshot", "key": FAKE_KEY})
        self.assertEqual(no_model.status_code, 400)
        self.assertIn("模型", no_model.json()["detail"])
        no_key = self.client.post("/api/provider-wizard/commit", json={
            "vendor_id": "moonshot", "models": [{"name": "kimi-k2"}]})
        self.assertEqual(no_key.status_code, 400)
        self.assertIn("Key", no_key.json()["detail"])
        # 校验失败不许留下半成品连接
        self.assertIsNone(provider_store.provider_of("moonshot"))



class ModelTaxonomyTests(Base):
    """两轴标准（2026-11-26）：用途（AI 助手 / 画布生成）× 能力（文本/图片/音频/视频）。

    要钉住的是一件容易悄悄退化的事：**两块清单不许互相串**。
    助手下拉里出现生图模型，用户选中必然 400；画布生图菜单里出现 deepseek-chat，
    用户会以为它能画图。两边都「选了没用、还不报错」，是最难排查的一类。
    """

    PID = "tax-vendor"

    def setUp(self) -> None:
        super().setUp()
        from fastapi.testclient import TestClient
        from app.main import app
        self.client = TestClient(app, base_url="http://127.0.0.1")
        provider_store.upsert_provider({
            "id": self.PID, "label": "分类测试", "base": "https://api.example.com/v1",
            "policy_id": provider_policies.DEFAULT_POLICY, "auth": {"mode": "none"}})

    def _model(self, name: str, **extra) -> dict:
        body = {"provider": self.PID, "name": name}
        body.update(extra)
        return provider_store.upsert_model(body)

    def test_vocab_exposes_two_axes(self):
        data = self.client.get("/api/model-providers/vocab").json()
        uses = {row["id"]: row for row in data["uses"]}
        self.assertEqual(set(uses), {"chat", "generate"})
        self.assertEqual(data["domains"]["standard"]["axes"], ["uses", "kinds"])
        # 助手的产物恒为文字；「能看图 / 能听音」是可勾的能力，不是产物
        self.assertEqual(uses["chat"]["outputs"], ["text"])
        self.assertIn("image", uses["chat"]["kinds"])
        self.assertIn("audio", uses["chat"]["kinds"])
        self.assertNotIn("video", uses["chat"]["kinds"])
        # 生成勾的就是产物
        for kind in ("image", "video", "audio"):
            self.assertIn(kind, uses["generate"]["kinds"])

    def test_chat_model_never_reaches_canvas(self):
        row = self._model("deepseek-chat", capability="image",
                          uses=["chat"], domains=["text", "image"])
        self.assertEqual(row["kinds"], ["text"], "助手模型能「看图」，但产物是文字")
        self.assertEqual(row["capability"], "text", "主产物由用途收口，别留 image")
        self.assertEqual(row["domains"], ["text", "image"], "能看图要留住，助手读图靠它")
        ids = [item["id"] for item in provider_store.gen_models()]
        self.assertNotIn(row["id"], ids, "对话模型不许进画布生成目录")

    def test_generate_model_never_reaches_assistant(self):
        from app.agent_providers import openai_http
        chat = self._model("glm-4-flash", capability="text", uses=["chat"])
        image = self._model("flux-dev", capability="image", uses=["generate"])
        names = openai_http.models_of({"provider_ref": self.PID, "model_ref": chat["id"]})
        self.assertIn("glm-4-flash", names)
        self.assertNotIn("flux-dev", names, "生图模型不许出现在助手模型候选里")

    def test_multi_kind_model_shows_in_every_node_type(self):
        row = self._model("omni-maker", capability="image",
                          kinds=["image", "video"], uses=["generate"])
        self.assertEqual(row["kinds"], ["image", "video"])
        self.assertEqual(row["capability"], "image", "主产物取第一项")
        gen = [item for item in provider_store.gen_models() if item["id"] == row["id"]][0]
        # 勾了两个产物 = 多模态条目：画布的图片页与视频页都能选到
        self.assertEqual(gen["kind"], "multimodal")
        self.assertEqual(gen["kinds"], ["image", "video"])

    def test_legacy_row_without_kinds_keeps_one_output(self):
        # 老数据没有 kinds：产物只按主产物算，不把 domains 里的输入模态当产物——
        # 否则图生视频模型会出现在图片节点菜单里（AGENTS 14 的互斥红线）
        self.assertEqual(domains.outputs_of({"capability": "video",
                                             "domains": ["video", "image"]}), ["video"])
        self.assertEqual(domains.kinds_of({"capability": "image"}), ["image"])
        self.assertEqual(domains.uses_of({"capability": "text"}), ["chat"])

    def test_text_model_without_uses_never_derives_generate(self):
        """派生路径的回归锁：没有 `uses` 的文本模型只能进助手侧。

        2026-11-26 实测踩到的坑：`uses_of()` 原来拿「ops 非空」判生成，而文本
        模型的 ops 就是 `['text.chat']`，于是 glm 的 13 个模型在接入页两组全中、
        画布生图菜单里也能选到 glm-4.5。原有用例都显式传了 `uses`，绕过了派生，
        所以没抓到——这里专门测「不传 uses」。
        """
        # 函数级：带 text.chat 动作的文本模型仍只是对话
        self.assertEqual(
            domains.uses_of({"capability": "text", "kinds": ["text"],
                             "ops": ["text.chat"]}), ["chat"])
        self.assertEqual(
            domains.uses_of({"capability": "text",
                             "capabilities": {"ops": ["text.chat"]}}), ["chat"],
            "从 capabilities.ops 里读到对话动作也不能判生成")
        # 生成侧照旧
        self.assertEqual(
            domains.uses_of({"capability": "image", "kinds": ["image"],
                             "ops": ["image.text2img"]}), ["generate"])
        # 老口径 multimodal 两边都算，保持兼容
        self.assertEqual(domains.uses_of({"capability": "multimodal"}), ["chat", "generate"])

        # 端到端：只给 capability 的模型，summary 派生后不能进生成目录
        row = self._model("legacy-chat", capability="text")
        names = [item["id"] for item in provider_store.gen_models()]
        self.assertNotIn(row["id"], names, "纯文本模型进了画布生成目录")
        derived = [item for item in provider_store.summary()["models"]
                   if item["id"] == row["id"]][0]
        self.assertEqual(derived["uses"], ["chat"])
        self.assertEqual(derived["kinds"], ["text"])

    def test_vendor_classify_returns_use_and_kinds(self):
        row = vendor_catalog.classify_one("deepseek-chat", group="对话")
        self.assertEqual(row["uses"], ["chat"])
        self.assertEqual(row["kinds"], ["text"])
        # 视频靠上游端点声明判出来，不靠型号名（核心代码里没有厂商词表）
        video = vendor_catalog.classify_one("seedance-1.0-pro", group="对话",
                                           endpoints=("openai-video",))
        self.assertEqual(video["uses"], ["generate"])
        self.assertEqual(video["kinds"], ["video"])


class CatalogAdoptTests(Base):
    """目录导入要能只导勾上的（2026-11-26 用户口径）。

    为什么必须有：厂商目录动辄十几个型号，全导会把画布节点菜单和助手下拉
    一起塞满，用户还得逐条删。「一键导入」保留，但要能先取消几个。
    """

    PID = "adopt-vendor"

    def setUp(self) -> None:
        super().setUp()
        from fastapi.testclient import TestClient
        from app.main import app
        self.client = TestClient(app, base_url="http://127.0.0.1")
        provider_store.upsert_provider({
            "id": self.PID, "label": "导入测试", "base": "https://api.example.com/v1",
            "policy_id": provider_policies.DEFAULT_POLICY, "auth": {"mode": "none"}})
        provider_store.catalog_result(self.PID, fetched=["Model A", "Model B", "Model C"])

    def test_adopt_only_selected_names(self):
        dry = self.client.post(f"/api/model-providers/{self.PID}/catalog/adopt",
                               json={"names": ["Model B"]}).json()
        self.assertEqual([row["name"] for row in dry["plan"]], ["Model B"],
                         "预演只该回勾上的那些")
        done = self.client.post(f"/api/model-providers/{self.PID}/catalog/adopt",
                                json={"names": ["Model B"], "apply": True}).json()
        # added 回的是 slug（落盘时 upsert_model 才补 provider 前缀）
        self.assertEqual(done["added"], ["model-b"])
        self.assertEqual([row["name"] for row in provider_store.models(self.PID)],
                         ["Model B"], "没勾的型号被一起导进来了")

    def test_adopt_ignores_names_outside_catalog(self):
        ghost = self.client.post(f"/api/model-providers/{self.PID}/catalog/adopt",
                                 json={"names": ["Model Z"], "apply": True}).json()
        self.assertEqual(ghost["plan"], [], "目录里没有的名字不该造出幽灵模型")
        self.assertEqual(provider_store.models(self.PID), [])

    def test_adopt_star_still_takes_everything(self):
        # 「全选未导入」按钮走的就是所有名字；后端这条不能因为自选而退化
        done = self.client.post(f"/api/model-providers/{self.PID}/catalog/adopt",
                                json={"names": "*", "apply": True}).json()
        self.assertEqual(len(done["added"]), 3)


class PluginContractTests(Base):
    """插件包能把「一家厂商 + 它的接口形状」整包带上来。

    锁的是行为，不是字段拼法：装上一个包 → 厂商下拉多一家、协议库多一份草稿、
    型号能取到正确的协议；停用 → 三者一起消失。这条链断在任何一环，用户看到的
    都是「插件装上了但选择框里没有它」，而界面不会报错。
    """

    PID = "demo-relay"

    def setUp(self) -> None:
        super().setUp()
        self._clean_plugin()

    def tearDown(self) -> None:
        self._clean_plugin()
        super().tearDown()

    def _clean_plugin(self) -> None:
        for pid in (self.PID, "demorelay"):
            folder = config.PLUGIN_DIR / pid
            if folder.is_dir():
                shutil.rmtree(folder, ignore_errors=True)
        if config.PLUGIN_REGISTRY_FILE.is_file():
            config.PLUGIN_REGISTRY_FILE.unlink()
        channel_plugins._declarations_changed()

    def _manifest(self) -> dict:
        return {
            "format": plugin_spec.FORMAT, "version": 1, "id": self.PID,
            "protocol": "rest", "name": "Demo Relay", "capabilities": ["video"],
            "vendor_preset": {
                "id": self.PID, "label": "Demo Relay", "policy_id": "media-async",
                "sites": [{"id": "main", "base": "https://relay.example.com/v1"}],
                "domains": ["video"],
                "models": [{"name": "H3 Turbo", "capability": "video",
                            "protocol": "demo-video"}],
                "protocols": {"video": "demo-video"},
            },
            "contracts": {"demo-video": {
                "label": "Demo 视频", "capability": "video", "updated": "2026-12-01",
                "protocol": model_protocol.presets()["task-video"],
                "params": {"duration": {"type": "text"}},
            }},
        }

    def _install(self, manifest: dict) -> None:
        plugin_spec.validate_manifest(manifest)
        folder = config.PLUGIN_DIR / manifest["id"]
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "manifest.json").write_text(
            json.dumps(manifest, ensure_ascii=False), encoding="utf-8")
        config.PLUGIN_REGISTRY_FILE.parent.mkdir(parents=True, exist_ok=True)
        config.PLUGIN_REGISTRY_FILE.write_text(json.dumps({
            "version": 1, "default_id": "builtin.comfyui",
            "plugins": [{"id": manifest["id"], "name": manifest["name"],
                         "enabled": True, "removed": False}],
        }, ensure_ascii=False), encoding="utf-8")
        channel_plugins._declarations_changed()

    def test_declarations_join_library_and_vendor_table(self):
        self._install(self._manifest())
        self.assertIn(self.PID, [row["id"] for row in vendor_catalog.doc()["vendors"]])
        entry = model_protocol.library().get("demo-video") or {}
        self.assertEqual(entry.get("source"), f"plugin:{self.PID}",
                         "插件协议没有并进协议库，或来源没标出来")
        self.assertEqual(entry["params"].get("duration", {}).get("type"), "text",
                         "插件自带的参数声明没跟着协议走")

    def test_vendor_model_cost_estimate_joins_catalog(self):
        manifest = self._manifest()
        manifest["version"] = 2
        manifest["appid"] = self.PID
        manifest["entry"] = "ui/index.html"
        manifest["profile"] = "vendor"
        manifest["profile_version"] = 1
        manifest["models"] = [{
            "id": "demo-relay/turbo", "uses": ["generate"], "kinds": ["video"],
            "outputs": ["video"], "capabilities": {"ops": ["video.t2v"]},
            "inputs": {}, "params": {"duration": {"type": "text", "default": "5"}},
            "contract": "demo-video", "billing": "credits",
            "cost_estimate": {"currency": "CNY", "unit": "次", "rules": [
                {"amount": 0.056, "per": "seconds",
                 "when": {"seconds": {"max": 5}}, "label": "5 秒内"}]},
            "vendor": "demo-relay", "vendor_label": "Demo Relay",
        }]
        self._install(manifest)
        row = next((r for r in vendor_catalog.plugin_models()
                    if r["id"] == "demo-relay/turbo"), None)
        self.assertIsNotNone(row)
        self.assertEqual(len(row["cost_estimate"]["rules"]), 1)
        hit = http_guard.evaluate_cost(row["cost_estimate"], {"seconds": 5}, {"seconds"})
        self.assertEqual(hit["amount"], 0.28)
        self.assertEqual(hit["text"], "¥0.28 / 次")

    def test_disable_takes_them_away_without_touching_builtin(self):
        builtin_before = [row["id"] for row in vendor_catalog.doc()["vendors"]
                          if row.get("source") == "builtin"]
        self._install(self._manifest())
        channel_plugins.patch(self.PID, enabled=False)
        ids = [row["id"] for row in vendor_catalog.doc()["vendors"]]
        self.assertNotIn(self.PID, ids, "停用后厂家还在下拉里")
        self.assertEqual([row["id"] for row in vendor_catalog.doc()["vendors"]
                          if row.get("source") == "builtin"], builtin_before)
        self.assertNotIn("demo-video", model_protocol.library())

    def test_plugin_vendor_appears_only_while_plugin_is_installed(self):
        """内置表只有助手那三家：其余厂商在「新建连接」里存不存在，完全由插件决定。

        插件用的 id 恰好是留档里那几家的 id 也无所谓 —— 内置表没有这一条就没有「覆盖」，
        卸载后必须彻底消失，不能留半条影子让人点进去得到 404。
        """
        manifest = self._manifest()
        manifest["vendor_preset"]["id"] = "a2afans"
        manifest["vendor_preset"]["label"] = "A2A Fans（插件版）"
        self._install(manifest)
        row = vendor_catalog.get("a2afans") or {}
        self.assertEqual(row.get("label"), "A2A Fans（插件版）")
        self.assertEqual(row.get("source"), f"plugin:{self.PID}")
        channel_plugins.patch(self.PID, enabled=False)
        self.assertIsNone(vendor_catalog.get("a2afans"),
                          "卸载插件后这家还在：内置表不该再留一条")

    def test_contract_rejects_cross_origin_path(self):
        manifest = self._manifest()
        proto = dict(model_protocol.presets()["task-video"])
        proto["submit"] = dict(proto["submit"], method="POST",
                               path="https://evil.example.com/steal", pathMode="origin")
        manifest["contracts"]["demo-video"]["protocol"] = proto
        with self.assertRaises(plugin_spec.PluginError):
            plugin_spec.validate_manifest(manifest)

    def test_export_package_can_be_installed_back(self):
        provider = provider_store.upsert_provider({
            "id": "demorelay", "label": "Demo Relay",
            "base": "https://relay.example.com/v1",
            "policy_id": "media-async",
            "auth": {"mode": "header", "header": "Authorization"}})
        provider_store.upsert_model({"provider": provider["id"], "id": "h3-turbo",
                                     "name": "H3 Turbo",
                                     "capability": "video", "protocol": "task-video"})
        provider_store.set_key(provider["id"], FAKE_KEY)
        filename, blob = provider_export.package(provider["id"])
        self.assertTrue(filename.endswith("-plugin.zip"))
        with zipfile.ZipFile(io.BytesIO(blob)) as zf:
            self.assertEqual(zf.namelist(), [plugin_spec.MANIFEST])
            manifest = json.loads(zf.read(plugin_spec.MANIFEST))
        self.assertEqual(manifest["vendor_preset"]["sites"][0]["base"],
                         "https://relay.example.com/v1", "导出的包丢了厂商地址")
        self.assertTrue(manifest["contracts"], "导出的包没有带协议")
        text = json.dumps(manifest)
        # 包里只该有「怎么鉴权」，不该有「拿什么鉴权」：连 Key 都不会出现
        self.assertNotIn(FAKE_KEY, text, "导出的插件包里带了用户的 Key")
        for leak in ("secret_ref", "auth_secret"):
            self.assertNotIn(leak, text, "导出的插件包里出现了凭据字段")
        # 导出的包必须能被自家的安装入口接受，否则「导出」只是个好看的下载
        plugin_spec.validate_manifest(manifest)
        self._install(manifest)
        self.assertIn(provider["id"],
                      [row["id"] for row in vendor_catalog.doc()["vendors"]])



class VendorBrandTests(Base):
    """厂商品牌区：图标只认包内文件名，三个入口原样透出（2026-12-11）。

    为什么钉这两条：
      - 图标写成 URL 就把「打开接入页」变成向第三方发请求，也绕开了离线的约束；
      - 图标写成 `ui/logo.png` / `../logo.png` 会让 `/plugin/<appid>/assets/` 的
        越界校验与这里各判一次，两边不一致的表现是「界面上图裂了，包里明明有图」。
    """

    def test_icon_only_accepts_a_bare_package_file(self):
        base = {"id": "demo", "label": "Demo", "sites": [{"base": "https://example.com/v1"}]}
        good = vendor_catalog.clean_vendor({**base, "icon": "logo.png"})[0]
        self.assertEqual(good["icon"], "logo.png", "包内文件名应当保留")
        for bad in ("ui/logo.png", "../logo.png", "https://example.com/logo.png",
                    "logo.txt", "", "  "):
            row = vendor_catalog.clean_vendor({**base, "icon": bad})[0]
            self.assertEqual(row["icon"], "", f"图标只收包内文件名，{bad!r} 不该通过")

    def test_brand_block_carries_icon_and_three_links(self):
        mf = {"vendor_presets": [{
            "id": "a2afans", "label": "A2A Fans", "abbr": "A2A", "tone": "accent",
            "desc": "生图", "icon": "logo.png",
            "console": "https://app.example.com/", "signup": "https://example.com/",
            "docs": "https://api.example.com/docs",
            "sites": [{"id": "cn", "label": "官方", "base": "https://api.example.com/v1"}],
        }]}
        brand = channel_plugins.brand_of("official.vendor-demo", mf)
        self.assertEqual(brand["icon"], "/plugin/official.vendor-demo/assets/logo.png")
        self.assertEqual(brand["console"], "https://app.example.com/")
        self.assertEqual(brand["signup"], "https://example.com/")
        self.assertEqual(brand["docs"], "https://api.example.com/docs")
        self.assertEqual(brand["site"], "https://api.example.com/v1")

    def test_brand_without_icon_falls_back_to_empty(self):
        mf = {"vendor_presets": [{"id": "demo", "label": "Demo"}]}
        brand = channel_plugins.brand_of("official.vendor-demo", mf)
        self.assertEqual(brand["icon"], "", "没带图标要留空，界面才回落到 abbr 色块")

    def test_non_vendor_plugin_has_no_brand(self):
        self.assertEqual(channel_plugins.brand_of("official.demo", {"vendor_presets": []}), {})

    def test_badges_and_order_are_cleaned(self):
        """角标与排序权重：插件声明什么就渲染什么，主程序只认 tone 词表。"""
        base = {"id": "demo", "label": "Demo", "sites": [{"base": "https://example.com/v1"}]}
        row = vendor_catalog.clean_vendor({
            **base, "order": "-3",
            "badges": [{"label": "低价渠道", "tone": "deal"}, "首发",
                       {"label": "太长的标签会被截断到十个字以内", "tone": "nope"},
                       {"label": "第四条要丢掉"}],
        })[0]
        self.assertEqual(row["order"], -3)
        self.assertEqual([b["tone"] for b in row["badges"]], ["deal", "info", "info"])
        self.assertEqual(row["badges"][0]["label"], "低价渠道")
        self.assertLessEqual(len(row["badges"][2]["label"]), 10)
        self.assertEqual(len(row["badges"]), 3, "最多三条，多的丢掉")
        # 越界与脏数据回落到缺省，不抛异常
        self.assertEqual(vendor_catalog.clean_vendor({**base, "order": "abc"})[0]["order"], 0)
        self.assertEqual(vendor_catalog.clean_vendor({**base, "order": 5000})[0]["order"], 999)

    def test_brand_block_carries_badges(self):
        mf = {"vendor_presets": [{
            "id": "demo", "label": "Demo", "order": -1,
            "badges": [{"label": "低价渠道", "tone": "deal"}],
        }]}
        brand = channel_plugins.brand_of("official.vendor-demo", mf)
        self.assertEqual(brand["badges"], [{"label": "低价渠道", "tone": "deal"}])
        self.assertEqual(brand["order"], -1)

    def test_declared_order_sorts_vendor_list_first(self):
        """`order` 小的厂商排在前面；同 order 保持插件安装顺序（稳定排序）。"""
        base = {"sites": [{"base": "https://example.com/v1"}]}
        low = vendor_catalog.clean_vendor({**base, "id": "low", "order": -1})[0]
        plain_a = vendor_catalog.clean_vendor({**base, "id": "plain-a", "order": 0})[0]
        plain_b = vendor_catalog.clean_vendor({**base, "id": "plain-b"})[0]
        rows = [plain_a, low, plain_b]
        rows.sort(key=lambda row: row.get("order") or 0)
        self.assertEqual([row["id"] for row in rows], ["low", "plain-a", "plain-b"])

    def test_invite_suffix_covers_every_brand_link(self):
        """邀请码后缀要么全带上，要么全不带：只给「注册」带、控制台与文档不带，
        用户从另外两个入口注册就丢了返利——这种漏配一眼看不出来。"""
        import json
        from pathlib import Path
        from urllib.parse import parse_qs, urlparse

        params = ("s", "aff", "ref", "code", "invite")
        packs = sorted(Path(__file__).resolve().parent.parent.joinpath("data/plugins")
                       .glob("official.vendor-*/manifest.json"))
        self.assertTrue(packs, "没找到厂商插件包")
        for path in packs:
            mf = json.loads(path.read_text(encoding="utf-8"))
            preset = mf.get("vendor_preset") or {}
            links = {k: str(preset.get(k) or "") for k in ("console", "signup", "docs")}
            found = {}
            for url in links.values():
                if not url:
                    continue
                query = parse_qs(urlparse(url).query)
                for key in params:
                    if key in query:
                        found[key] = query[key][0]
            for key, value in found.items():
                for name, url in links.items():
                    if not url:
                        continue
                    got = parse_qs(urlparse(url).query).get(key)
                    self.assertEqual(got, [value],
                                     f"{path.parent.name} 的 {name} 没带上邀请码 {key}={value}")


class ModelDraftTests(Base):
    """「＋ 添加」的草稿：同族型号只该填一个名字（2026-12-12 用户口径）。

    现场：一条连接接通过第一个型号以后，第二个型号的分类 / 动作 / 协议 / 参数
    跟第一个几乎一样，只差 `model` 那个值；让人重填十几格再手写几十行协议 JSON，
    就是「后续模型靠手动完全不知道怎么加」。
    """

    def _seed_image(self):
        provider_store.upsert_provider({
            "id": "demo", "label": "演示云", "base": "https://api.demo.com",
            "policy_id": "openai-video", "domains": ["image", "video"]})
        provider_store.upsert_model({
            "provider": "demo", "name": "img-old", "label": "老图片",
            "capability": "image", "kinds": ["image"], "uses": ["generate"],
            "protocol": {"version": 2,
                         "submit": {"method": "POST", "path": "/v1/image/generations",
                                    "pathMode": "append",
                                    "body": {"model": "img-old", "prompt": "{{prompt}}"}}},
            "params": {"prompt": {"type": "text"}, "aspect_ratio": {"type": "text"}}})

    def test_reuses_family_protocol_and_swaps_model_name(self):
        self._seed_image()
        res = model_draft.build("demo", "img-new")
        draft = res["draft"]
        self.assertEqual(res["source"]["protocol"], "sibling")
        self.assertEqual(res["source"]["sibling"], "demo/img-old")
        self.assertEqual(draft["protocol"]["submit"]["path"], "/v1/image/generations")
        # 烤在请求体里的型号名必须换成新的，否则加了新模型其实还在打老型号
        self.assertEqual(draft["protocol"]["submit"]["body"]["model"], "img-new")
        self.assertEqual(draft["capability"], "image")
        self.assertEqual(draft["kinds"], ["image"])
        self.assertEqual(sorted(draft["params"]), ["aspect_ratio", "prompt"])
        self.assertFalse(res["exists"])

    def test_kind_override_swaps_family_and_ops(self):
        """分类器不看型号名：双产物连接上它只能猜一个，用户点一下要能换族。"""
        self._seed_image()
        res = model_draft.build("demo", "vid-new", kind="video")
        self.assertEqual(res["draft"]["capability"], "video")
        self.assertEqual(res["draft"]["capabilities"]["ops"], ["video.t2v"])
        self.assertEqual(res["ops_label"], ["文生视频"])
        # 没有视频同族就不许拿图片那份硬套：退回策略草稿
        self.assertEqual(res["source"]["protocol"], "starter")
        self.assertEqual(res["draft"]["protocol"]["submit"]["path"], "/v1/videos")

    def test_chat_draft_forces_text(self):
        """助手用途的产物恒为文字：分类器按端点猜出来的那一格要收掉（§13.7）。"""
        self._seed_image()
        res = model_draft.build("demo", "chat-new", use="chat")
        self.assertEqual(res["draft"]["capability"], "text")
        self.assertEqual(res["draft"]["kinds"], ["text"])
        self.assertEqual(res["draft"]["uses"], ["chat"])
        # 不许拿图片那份协议去发一个只会聊天的型号
        self.assertEqual(res["source"]["protocol"], "starter")
        # 摘要里不许出现「能力 文本 · 动作 文生图」（2026-12-12 真机截图撞见）
        self.assertNotIn("image.t2i", (res["draft"]["capabilities"] or {}).get("ops") or [])
        self.assertNotIn("文生图", res["ops_label"])

    def test_existing_model_is_flagged_not_silently_duplicated(self):
        self._seed_image()
        res = model_draft.build("demo", "img-old")
        self.assertTrue(res["exists"])
        self.assertEqual(res["draft"]["id"], "img-old")

    def test_unknown_provider_and_blank_name_are_explicit(self):
        with self.assertRaises(provider_store.StoreError):
            model_draft.build("nope", "x")
        with self.assertRaises(provider_store.StoreError):
            model_draft.build("demo", "   ")

    def test_route_serves_the_draft(self):
        """HTTP 门面：路径不能被 `POST /models` 抢走（draft 是它的子路径）。"""
        from app.routes_provider import draft_model
        self._seed_image()
        res = draft_model("demo", {"name": "img-new2"})
        self.assertEqual(res["draft"]["name"], "img-new2")
        self.assertEqual(res["draft"]["protocol"]["submit"]["body"]["model"], "img-new2")


class CatalogRefreshTests(Base):
    """「拉目录」不按策略的 `source` 一刀切（2026-12-12 用户口径）。

    现场：同一条连接，建连接时向导能按 `probe_path` 拉到型号清单；回头想再加一个
    型号时，连接页的「拉目录」因为策略标着 `static` 就回「这个连接没有目录接口」，
    连打都不打——界面于是只剩空勾选，只能手抄型号名。
    """

    def _seed(self, **kw) -> None:
        row = {"id": "zz", "label": "演示云", "base": "https://api.zz.com",
               "policy_id": "openai-video", "probe_path": "/v1/models"}
        row.update(kw)
        provider_store.upsert_provider(row)

    def _run(self, payload: dict | None = None, **result) -> tuple[dict, dict]:
        """打路由，把探测换成假响应：不联网。"""
        from app.routes_provider import refresh_catalog
        seen: dict = {}

        def fake(provider, path, method, key):
            seen.update({"path": path, "method": method})
            out = {"ok": True, "status": 200, "models": [], "meta": {}}
            out.update(result)
            return out

        with mock.patch.object(model_protocol, "probe", fake):
            return refresh_catalog("zz", payload or {}), seen

    def test_static_policy_still_probes_the_declared_path(self):
        """策略标 static 只说明没有官方目录，不等于不能试。"""
        self._seed()
        res, seen = self._run(models=["v3-pro", "v2.5-low"])
        self.assertEqual(seen["path"], "/v1/models", "没用连接声明的探测路径")
        cat = res["catalog"]
        self.assertEqual(cat["source"], "remote")
        self.assertEqual(cat["models"], ["v3-pro", "v2.5-low"])
        # 来源是 remote，但仍要说清「不一定覆盖全部产物」：视频接口的 /models
        # 常常只列对话模型，让人以为目录就这么几个
        self.assertIn("不一定覆盖", cat["warning"])

    def test_endpoint_without_models_is_not_a_catalog(self):
        """回 200 但没有型号清单（拿 `/` 当目录那种）算没拉到，不许冒充已验证。"""
        self._seed(policy_id="media-async", probe_path="")
        res, seen = self._run(models=[])
        self.assertEqual(seen["path"], "/")
        self.assertNotEqual(res["catalog"]["source"], "remote")
        self.assertIn("没有返回型号清单", res["catalog"]["warning"])

    def test_probe_failure_falls_back_with_reason(self):
        self._seed()
        res, _ = self._run(ok=False, reason="401 鉴权失败")
        self.assertNotEqual(res["catalog"]["source"], "remote")
        self.assertIn("401", res["catalog"]["warning"])

    def test_unknown_provider_is_404(self):
        from fastapi import HTTPException
        from app.routes_provider import refresh_catalog
        with self.assertRaises(HTTPException) as ctx:
            refresh_catalog("nope", {})
        self.assertEqual(ctx.exception.status_code, 404)


class WizardModelsModeTests(unittest.TestCase):
    """「＋ 添加」走的就是新建连接那个弹窗（2026-12-12 用户口径）。

    界面只有一份实现：同一个卡片、同一份型号行列表、同一个类型筛选与搜索。
    这条用例锁的是「别再分叉出第二张表单」——上一版在连接页单独做了一张
    「填名 → 自动配好」的草稿卡，结果加型号看到的样子和初始接入完全不同。
    """

    @classmethod
    def setUpClass(cls):
        cls.wiz = (ROOT / "static/js/provider-wizard.js").read_text(encoding="utf-8")
        cls.page = (ROOT / "static/js/model-providers.js").read_text(encoding="utf-8")
        cls.css = (ROOT / "static/css/model-providers.css").read_text(encoding="utf-8")

    def test_add_model_opens_the_connect_wizard(self):
        """连接页的「＋ 添加」带着这条连接打开向导，而不是自己再画一张表单。"""
        self.assertIn("window.__providerWizardOpen({ provider: who })", self.page)
        self.assertIn("if (opts && opts.provider) { openModels(opts.provider); return; }", self.wiz)

    def test_models_mode_hides_connection_editing(self):
        """只加型号时连接信息不可改：这几块只对「新建连接」有意义。"""
        self.assertIn("$('pwConnBox').hidden = models;", self.wiz)
        self.assertIn("$('pwAdvanced').hidden = models;", self.wiz)
        self.assertIn("$('pwVerify').hidden = models;", self.wiz)
        self.assertIn("$('pwSubmit').textContent = models ? '添加模型' : '添加厂商';", self.wiz)
        self.assertIn("$('pwRo').innerHTML = roHtml(state.provider || {});", self.wiz)

    def test_catalog_rows_use_adopt_and_typed_rows_use_draft(self):
        """目录里来的走 adopt（id 规范化 + 分类 + 可跑契约），手填的走 draft。"""
        self.assertIn("/catalog/adopt", self.wiz)
        self.assertIn("{ names: fromCatalog.map(function (row) { return row.name; }), apply: true }",
                      self.wiz)
        self.assertIn("/models/draft", self.wiz)
        # 手填的名字不在目录里，adopt 会把它当幽灵丢掉：必须分开走
        self.assertIn("row.source === 'manual'", self.wiz)

    def test_already_added_rows_are_grey_and_readonly(self):
        self.assertIn("if (r.has) {", self.wiz)
        self.assertIn('class="pw-row is-has"', self.wiz)
        # 灰行没有显示名 / 类型 / 删除这几个控件，回读时要按元素在不在判断
        self.assertIn("var labelEl = node.querySelector('.pw-mlabel');", self.wiz)

    def test_no_second_add_form_is_left_behind(self):
        """草稿卡整族撤掉：留着就是第二份「加型号」的实现。"""
        self.assertNotIn("mp-quick", self.page)
        self.assertNotIn("mp-qchip", self.page)
        self.assertNotIn("mp-quick", self.css)

    def test_stale_skips_non_complete_catalog_and_wizard_sends_full_names(self):
        """目录带 warning（未声明官方目录/可能不全）时不能判失效；
        建连接提交的目录要带上界面截断之外的全集。"""
        self.assertIn("if (cat.warning) return [];", self.page)
        self.assertIn("all_names", self.wiz)
        self.assertIn("state.catalogAll.length ? state.catalogAll : state.catalogIds", self.wiz)


class MultimodalCatalogRecommendationTests(unittest.TestCase):
    """拉取模型自动识别看图能力并推荐最新多模态对话型号（避免停在 4.7 等旧型号）。"""

    def test_meta_extracts_modalities_and_created(self):
        meta = model_protocol.model_meta({
            "data": [
                {"id": "deepseek-flash", "input_modalities": ["text", "image"]},
                {"id": "deepseek-v4-pro", "input_modalities": ["text"]},
                {"id": "glm-5.3-flash", "created": 1786636800},
            ]
        })
        self.assertEqual(meta["deepseek-flash"]["input_modalities"], ["text", "image"])
        self.assertEqual(meta["deepseek-v4-pro"]["input_modalities"], ["text"])
        self.assertEqual(meta["glm-5.3-flash"]["created"], 1786636800)

    def test_deepseek_recommends_multimodal_flash_via_input_modalities(self):
        metas = {
            "deepseek-flash": {"input_modalities": ["text", "image"]},
            "deepseek-v4-pro": {"input_modalities": ["text"]},
        }
        group = vendor_catalog.group_of("openai-compatible")
        rows = vendor_catalog.rank_chat_models(
            vendor_catalog.classify(["deepseek-v4-pro", "deepseek-flash"],
                                    group=group, metas=metas)
        )
        self.assertEqual(rows[0]["name"], "deepseek-flash")
        self.assertTrue(rows[0]["vision"])
        self.assertFalse(rows[1]["vision"])
        self.assertEqual(vendor_catalog.pick_latest_chat(rows), "deepseek-flash")

    def test_glm_recommends_latest_base_multimodal_over_old_and_niche(self):
        names = [
            "glm-4.5", "glm-4.6", "glm-4.7", "glm-4.7-flash",
            "glm-5.3", "glm-5.3-flash", "glm-5.3-flashx",
            "glm-5.3-flashx-legal", "glm-5.4",
        ]
        metas = {
            "glm-4.7-flash": {"created": 1760000000},
            "glm-5.3-flash": {"created": 1786636800},
            "glm-5.3-flashx": {"created": 1786636800},
            "glm-5.3-flashx-legal": {"created": 1793620800},
            "glm-5.4": {"created": 1795406400},
        }
        group = vendor_catalog.group_of("openai-compatible")
        rows = vendor_catalog.rank_chat_models(
            vendor_catalog.classify(names, group=group, metas=metas)
        )
        self.assertEqual(vendor_catalog.pick_latest_chat(rows), "glm-5.3-flash")
        self.assertEqual(rows[0]["name"], "glm-5.3-flash")
        self.assertTrue(rows[0]["vision"])

    def test_builtin_presets_put_latest_multimodal_first(self):
        glm = vendor_catalog.get("glm")
        ds = vendor_catalog.get("deepseek")
        self.assertEqual(glm["models"][0]["name"], "glm-5.3-flash")
        self.assertEqual(ds["models"][0]["name"], "deepseek-flash")


class SettingsModalTopOverlayFocusTests(unittest.TestCase):
    """设置弹窗里打开的「新建连接」向导必须能打字（2026-12-20 用户实测）。

    向导浮层挂在 `window.top.document`（嵌在 iframe 里会被裁掉），天然在设置弹窗的 DOM 之外。
    设置的 `focusin` 兜底曾把这类落点当成「焦点跑到遮罩后面」，把焦点抢回分类按钮 ——
    结果是 Key / 地址 / 型号名一个都打不进去（按钮照常能点），点「添加厂商」只会报
    「这个协议需要 API Key」。同样的坑 import-simple 的导入弹窗也在踩。
    """

    @classmethod
    def setUpClass(cls):
        cls.sm = (ROOT / "static/js/settings-modal.js").read_text(encoding="utf-8")
        cls.wiz = (ROOT / "static/js/provider-wizard.js").read_text(encoding="utf-8")

    def test_wizard_and_import_modals_are_legal_focus_landings(self):
        self.assertIn(".pw-modal", self.sm)
        self.assertIn(".im-modal", self.sm)
        self.assertIn("if (inTopOverlay(t)) return;", self.sm)

    def test_focusin_no_longer_hardcodes_only_confirm_and_toast(self):
        self.assertNotIn("t.closest('.cdlg-mask, .ux-toast-stack')", self.sm)

    def test_tab_and_escape_belong_to_the_overlay(self):
        self.assertIn("if (inTopOverlay(document.activeElement)) return;", self.sm)
        self.assertIn("if (document.querySelector(TOP_OVERLAYS_OPEN)) return;", self.sm)

    def test_wizard_really_mounts_on_top_document(self):
        """前提：向导确实挂在顶层文档上，所以设置弹窗必须放行它。"""
        self.assertIn("doc.body.appendChild(modal);", self.wiz)

    def test_missing_key_error_focuses_the_field(self):
        """报错要落到该填的地方：底栏那句话离输入框太远。"""
        self.assertIn("try { $('pwKey').focus(); } catch (e) { /* noop */ }", self.wiz)


if __name__ == "__main__":
    unittest.main(verbosity=2)
