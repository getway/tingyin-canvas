# -*- coding: utf-8 -*-
"""厂商插件集成冒烟：打包 → 导入 → 启用 → 厂商 / 契约可见。

用独立临时数据目录，不碰开发者本机的 data/、assets/。不需要 API Key，
也不发任何生成请求；验证的是「导入就能用」的本地链路。
"""
from __future__ import annotations

import atexit
import json
import os
import pathlib
import shutil
import sys
import tempfile
import unittest
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
TEMP_ROOT = pathlib.Path(tempfile.mkdtemp(prefix="vendor_plugin_integration_"))
os.environ["SIMPLE_HOME"] = ""
os.environ["SIMPLE_DATA_DIR"] = str(TEMP_ROOT / "data")
os.environ["SIMPLE_CANVAS_DIR"] = str(TEMP_ROOT / "data" / "canvases")
os.environ["SIMPLE_ASSET_DIR"] = str(TEMP_ROOT / "assets")
os.environ["SIMPLE_LOG_DIR"] = str(TEMP_ROOT / "logs")
os.environ["SIMPLE_PREVIEW_DIR"] = str(TEMP_ROOT / "data" / "previews")
os.environ["SIMPLE_OPEN_BROWSER"] = "0"
sys.path.insert(0, str(ROOT))

from app import (channel_plugins, gen_catalog, model_protocol,  # noqa: E402
                 plugin_spec, plugin_v2, provider_store, vendor_catalog)

atexit.register(shutil.rmtree, TEMP_ROOT, True)


class VendorPluginInstallTests(unittest.TestCase):
    def test_install_enable_vendor_and_contracts(self):
        folder = ROOT / "examples/plugins/vendor-zzai"
        with tempfile.TemporaryDirectory(prefix="vendor_zip_") as tmp:
            archive = pathlib.Path(tmp) / "vendor-zzai.zip"
            with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as zf:
                for path in sorted(folder.rglob("*")):
                    if path.is_file():
                        zf.write(path, path.relative_to(folder).as_posix())
            mf, sha, summary = plugin_spec.inspect_zip(archive)
            self.assertEqual(summary["profile"], "vendor")
            self.assertEqual(summary["vendor"], "zzai")
            self.assertEqual(summary["contracts"], 3)
            self.assertEqual(summary["models"], 36)  # 29 + 折扣通道 6 视频 + 图层拆分 1
            incoming = plugin_spec.unpack(archive)
            installed = channel_plugins.commit(mf, incoming, sha)
            self.assertTrue(installed["installed"])
            channel_plugins.patch(mf["id"], enabled=True, verified=True)

        vendor = vendor_catalog.get("zzai")
        self.assertIsNotNone(vendor, "启用插件后厂商下拉里应直接出现 zzai")
        self.assertEqual(vendor["source"], "plugin:official.vendor-zzai")
        self.assertEqual(vendor["probe_path"], "/v1/models")

        proto = model_protocol.starter_contract(
            "openai-video", "seedance-2.0-mini-t2v", vendor,
            capability="video", preset="videos-metadata")["protocol"]
        self.assertEqual(proto["submit"]["path"], "/v1/videos")
        self.assertEqual(proto["response"]["urls"], "metadata.url")
        self.assertEqual(proto["download"]["path"], "/v1/videos/{{task_id}}/content")

        legacy = model_protocol.starter_contract(
            "openai-video", "minimax-h3-comfyui-max", vendor,
            capability="video", preset="task-video")["protocol"]
        self.assertEqual(legacy["submit"]["path"], "/v1/video/generations")
        self.assertEqual(legacy["response"]["urls"], "data.result_url")

        image = model_protocol.starter_contract(
            "openai-video", "seedream-v5-pro-t2i", vendor,
            capability="image", preset="task-image")["protocol"]
        self.assertEqual(image["submit"]["path"], "/v1/image/generations")

        # 契约参数档位：task-image 的分辨率是带 aspect_value / tier 的 select，
        # 画布参数条据此渲染「比例 / 清晰度 / 张数」卡（与内置图片节点同一交互）。
        params = model_protocol.params_of("task-image")
        res = params.get("resolution") or {}
        self.assertEqual(res.get("type"), "select")
        opts = res.get("options") or []
        self.assertTrue(opts, "task-image 分辨率应有档位")
        self.assertTrue(all(o.get("aspect_value") and o.get("tier") for o in opts))
        # 画幅要有入口：要么单列 `ratio` / `aspect_ratio`，要么由「比例 × 档位」合成的
        # 虚拟尺寸参数承担（新口径，见 app/param_std.py）。两样都没有，画布参数条上
        # 就没有选画幅的地方，用户只能靠提示词碰运气。
        self.assertTrue(
            "ratio" in params or "aspect_ratio" in params
            or all(o.get("aspect_value") for o in opts),
            "画幅参数要有声明（单列 ratio 或 resolution 带 aspect_value）")

        rows = gen_catalog.models()
        ids = [str(row.get("id") or "") for row in rows]
        self.assertEqual(len(ids), len(set(ids)), "目录里同一个模型 id 不该出现两次")
        # 插件只提供「接入定义」，不替用户往应用库塞应用：装完、启用、但一条也没在
        # 「模型接入」勾过时，目录里一条 zzai 型号都不该有。装个包就白得 22 个应用，
        # 用户会以为是自己加的（2026-12-10 截图：ToAPIs 白得 20 条）。
        self.assertFalse([i for i in ids if i.startswith("zzai/")],
                         "插件声明的型号不该在未采纳时自动进目录")

        # 用户在「模型接入」勾了一条 → 才进目录，且带上插件声明的门面与参数
        provider_store.upsert_provider({
            "id": "zzai", "label": "ZZ AI", "base": "https://api.seedance.nz",
            "policy_id": "openai-video"})
        provider_store.upsert_model({
            "provider": "zzai", "name": "seedance-2.0-mini-t2v",
            "label": "Seedance 2.0 mini", "capability": "video"})
        gen_catalog.invalidate()
        adopted_ids = [str(row.get("id") or "") for row in gen_catalog.models()]
        self.assertIn("zzai/seedance-2.0-mini-t2v", adopted_ids,
                      "用户在模型接入勾过的型号必须进目录")
        self.assertNotIn("zzai/seedance-2.0-pro-t2v", adopted_ids,
                         "没勾的同厂商型号仍不该出现")
        # 采纳之后数据在 providers.json 里，跟插件的启停无关：插件只是预设来源，
        # 停用它不该把用户自己登记过的型号下线（旧语义是「声明即上线」，才会跟着消失）。
        channel_plugins.patch(mf["id"], enabled=False)
        vendor_catalog.reset_plugin_cache()
        after = [str(row.get("id") or "") for row in gen_catalog.models()]
        self.assertIn("zzai/seedance-2.0-mini-t2v", after,
                      "已采纳的型号不该被插件停用带走")

    def test_model_tier_family_and_description_are_declared(self):
        """目录排序只认插件声明：tier / family / description 必须原样落到包里。

        这一条锁的是「插件更新只做插件适配」：导入面板的排序、默认勾选与说明
        全由这三个字段驱动，主程序不按型号名猜。字段拼错要当场 400，而不是
        装上了却按名字乱排。
        """
        from app import plugin_spec as spec

        manifest = json.loads((ROOT / "examples/plugins/vendor-zzai/manifest.json")
                              .read_text(encoding="utf-8"))
        clean = spec.validate_manifest(manifest)
        rows = {str(item["id"]).split("/", 1)[-1]: item
                for item in clean["vendor_models"]}
        heavy = rows["seedance-2.5-discount-t2v"]
        self.assertEqual(heavy["tier"], "standard")
        self.assertEqual(heavy["family"], "seedance-2.5-discount")
        self.assertTrue(heavy["description"], "型号声明里没有说明")
        self.assertEqual(rows["seedream-v5-pro-t2i"]["tier"], "flagship")

        bad = json.loads(json.dumps(manifest))
        bad["models"][0]["tier"] = "legendary"
        with self.assertRaises(spec.PluginError):
            spec.validate_manifest(bad)

    def test_discount_models_declare_price_and_reach_catalog(self):
        """折扣通道的牌价要「插件里有、采纳后目录也有、试算算得出」。

        三处缺一不可：插件清单写 `cost_estimate`、`capability.declare` 带出来、
        `provider_store.gen_models()` 拼目录行时保留。任何一处断了，界面都只剩
        「厂商未提供预估」——2026-12-11 这 7 条型号正是三处全断。
        """
        from app import capability, http_guard

        folder = ROOT / "examples/plugins/vendor-zzai"
        with tempfile.TemporaryDirectory(prefix="vendor_zip_") as tmp:
            archive = pathlib.Path(tmp) / "vendor-zzai.zip"
            with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as zf:
                for path in sorted(folder.rglob("*")):
                    if path.is_file():
                        zf.write(path, path.relative_to(folder).as_posix())
            mf, sha, _summary = plugin_spec.inspect_zip(archive)
            channel_plugins.commit(mf, plugin_spec.unpack(archive), sha)
            channel_plugins.patch(mf["id"], enabled=True, verified=True)
        vendor_catalog.reset_plugin_cache()

        declared = vendor_catalog.declared_models("zzai")
        heavy = declared.get("seedance-2.0-discount-t2v") or {}
        self.assertTrue(heavy.get("cost_estimate"), "折扣型号在插件里没写牌价")
        # 480p 挡位 ¥0.2875/秒：5 秒 ≈ ¥1.4375
        hit = http_guard.evaluate_cost(heavy["cost_estimate"],
                                       {"tier": "480p", "duration": "5"},
                                       {"tier", "duration"})
        self.assertAlmostEqual(hit["amount"], 1.4375, places=4)

        layer = declared.get("zhenzhen-image-nb-3-layer-decomposition-lowprice") or {}
        layer_hit = http_guard.evaluate_cost(layer.get("cost_estimate"), {}, set())
        self.assertAlmostEqual(layer_hit["amount"], 0.5, places=4, msg="图层拆分应是固定 0.5 元/次")

        # 采纳：preset 的牌价要跟着 declare 出来，落库后目录行仍带着
        provider_store.upsert_provider({
            "id": "zzai", "label": "ZZ AI", "base": "https://api.seedance.nz",
            "policy_id": "openai-video"})
        try:
            plan = capability.adopt_plan(["seedance-2.0-discount-t2v"], [], provider="zzai",
                                         presets={"seedance-2.0-discount-t2v": heavy})
            self.assertTrue(plan[0].get("cost_estimate"), "declare 把牌价吃了")
            provider_store.upsert_model({**plan[0], "provider": "zzai"})
            gen_catalog.invalidate()
            row = next((r for r in gen_catalog.models()
                        if r.get("id") == "zzai/seedance-2.0-discount-t2v"), None)
            self.assertIsNotNone(row)
            self.assertIsNotNone(row.get("cost_estimate"), "目录行没带上估价")
            self.assertTrue(row["cost_estimate"].get("rules"), "估价里没有规则就不算「有预估」")
        finally:
            # 同一个临时数据目录被两条用例共用，自己造的型号要自己收走，
            # 否则「未采纳时目录里不该有 zzai 型号」那条断言会被这里污染。
            try:
                provider_store.remove_model("zzai/seedance-2.0-discount-t2v")
                provider_store.remove_provider("zzai")
            except Exception:  # noqa: BLE001 - 清理失败不该盖住真实断言结果
                pass
            gen_catalog.invalidate()


if __name__ == "__main__":
    unittest.main(verbosity=2)
