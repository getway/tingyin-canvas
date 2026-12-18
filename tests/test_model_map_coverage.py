# -*- coding: utf-8 -*-
"""ship 模板占位符覆盖的已知缺口快照 + krea2 声明一致性（离线、秒级）。

背景（2026-12-18 实机，仙宫云 v2 镜像）：ship=true 的 krea2 两模板有
11 个占位符不在随包默认表、upscale-kandinsky-sr2 缺 VAE 占位符，另有
两条既有映射指向镜像里不存在的文件。用户已明确：模型映射在本地、晚点
再搞，本批不动 `model_map.default.json`。所以这里不写「必须全覆盖」
的断言（那会当场变红、逼人去改默认表），而是把缺口钉成快照：

- 缺口变多（新模板漏配）→ 红，说明又漏了；
- 缺口变少（用户本地/后续把默认表补齐了）→ 也红，提醒把快照更新掉，
  并可把本文件换回全覆盖断言。

运行：`python tests/test_model_map_coverage.py`
"""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.workflow_models import is_placeholder  # noqa: E402

SPEC = ROOT / "workflows" / "_spec"
CANVAS = ROOT / "workflows" / "canvas"

# 已知缺口（2026-12-18 实机核对）：ship 模板里默认表解不掉的占位符。
# 映射补齐后删掉对应行；全补齐后本表应为空，届时改回全覆盖断言。
KNOWN_MISSING = {
    "builtin/krea2-character": [
        "model-krea2-clip-qwen3vl.safetensors",
        "model-krea2-lora-fengqing.safetensors",
        "model-krea2-lora-textfusion.safetensors",
        "model-krea2-lora-tianmo.safetensors",
        "model-krea2-unet-raw.safetensors",
        "model-krea2-unet-turbo.safetensors",
        "model-krea2-vae-ema.safetensors",
        "model-krea2-vae-qwenimage.safetensors",
        "model-seedvr2-unet.safetensors",
    ],
    "builtin/krea2-scene": [
        "model-krea2-clip-qwen3vl.safetensors",
        "model-krea2-lora-afterlight.safetensors",
        "model-krea2-lora-mj.safetensors",
        "model-krea2-lora-textfusion.safetensors",
        "model-krea2-unet-raw.safetensors",
        "model-krea2-unet-turbo.safetensors",
        "model-krea2-vae-ema.safetensors",
        "model-krea2-vae-qwenimage.safetensors",
        "model-seedvr2-unet.safetensors",
    ],
    "builtin/upscale-kandinsky-sr2": [
        "model-kandinsky-sr2-vae.safetensors",
    ],
}

# 已知指向镜像里不存在文件的既有条目（同上，延后修；修好后更新快照）。
# 实机存在的是 qwen3vl_32b_minimax_h3_int8_convrot.safetensors 与
# Kandinsky-ImageSR-2.0-INT8-ConvRot.safetensors。
KNOWN_STALE_VALUES = {
    "model-continuum-clip.safetensors":
        "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors",
    "model-kandinsky-sr2-1.safetensors":
        "Kandinsky-ImageSR-2.0-BF16-x1x2x4-single.safetensors",
}


def _load(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def _placeholders(node, found: set) -> set:
    if isinstance(node, str):
        if is_placeholder(node):
            found.add(node)
    elif isinstance(node, list):
        for item in node:
            _placeholders(item, found)
    elif isinstance(node, dict):
        for item in node.values():
            _placeholders(item, found)
    return found


class KnownGapSnapshotTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.apps = _load(SPEC / "builtin_apps.json")["apps"]
        cls.entries = _load(SPEC / "model_map.default.json")["entries"]

    def test_ship_missing_placeholders_match_snapshot(self):
        """双扫工作流 + 同名 config（locked 里也写占位符，只扫工作流会漏）。"""
        missing: dict[str, list[str]] = {}
        seen: set[str] = set()
        for row in self.apps:
            if not row.get("ship"):
                continue
            workflow = ROOT / "workflows" / row["workflow"]
            config = workflow.with_name(workflow.stem + ".config.json")
            found: set[str] = set()
            for path in (workflow, config):
                self.assertTrue(path.is_file(), f"{row['id']} 缺文件 {path.name}")
                _placeholders(_load(path), found)
            seen |= found
            left = sorted(found - set(self.entries))
            if left:
                missing[row["id"]] = left
        self.assertTrue(seen, "ship 模板一个占位符都没扫到，清单或判据坏了")
        self.assertEqual(
            missing, KNOWN_MISSING,
            "占位符缺口与快照不一致：变多=新漏配，变少=映射已补齐请更新快照")

    def test_known_stale_values_match_snapshot(self):
        for placeholder, stale in KNOWN_STALE_VALUES.items():
            self.assertEqual(self.entries[placeholder]["file"], stale,
                             f"{placeholder} 已改指向，请更新已知缺口快照")

    def test_entries_have_file_role_title(self):
        for placeholder, item in self.entries.items():
            self.assertTrue(is_placeholder(placeholder), placeholder)
            self.assertTrue(str(item.get("file") or "").strip(), placeholder)
            self.assertIn(item.get("role"),
                          ("unet", "clip", "vae", "lora", "upscale"), placeholder)
            self.assertTrue(str(item.get("title") or "").strip(), placeholder)


class Krea2ModeDeclarationTests(unittest.TestCase):
    """krea2 两模板实际是纯文生图：模板里 5 个 LoadImage 无消费者。

    声明口径必须与事实一致——modes 只报 t2i/text、ref_slots 为 0、
    config fields 不再摆 5 个参考图槽。反过来若声明 edit/i2i + 5 槽，
    图片节点挂图自动切 edit 后会以为能吃参考图，图却被静默丢弃；
    现在挂图切 edit 会明确报工具不兼容，那才是对的。
    """

    def test_declaration_matches_workflow_fact(self):
        apps = {row["id"]: row for row in _load(SPEC / "builtin_apps.json")["apps"]}
        profiles = _load(SPEC / "capability_profiles.json")["profiles"]
        krea2_profile = next(p for p in profiles if p["id"] == "krea2")
        self.assertEqual(krea2_profile["ops"], ["image.t2i"])
        for app_id, name in (("builtin/krea2-character", "character"),
                             ("builtin/krea2-scene", "scene")):
            row = apps[app_id]
            self.assertEqual(row["modes"], ["t2i", "text"], app_id)
            self.assertEqual(row["capabilities"]["ref_slots"]["image"], 0, app_id)
            config = _load(CANVAS / f"IMG-Krea2-{name}.config.json")
            ref_fields = [f["id"] for f in config["fields"]
                          if f["id"].startswith("f_ref_image_")]
            self.assertEqual(ref_fields, [], f"{name} config 还摆着死参考图槽")
            workflow = _load(CANVAS / f"IMG-Krea2-{name}.json")
            consumers = set()
            for node in workflow.values():
                stack = [node.get("inputs") or {}]
                while stack:
                    item = stack.pop()
                    if isinstance(item, list):
                        if len(item) == 2 and isinstance(item[0], str):
                            consumers.add(item[0])
                        else:
                            stack.extend(item)
                    elif isinstance(item, dict):
                        stack.extend(item.values())
            load_images = [nid for nid, node in workflow.items()
                           if node["class_type"] == "LoadImage"]
            self.assertTrue(load_images, f"{name} 模板结构变了，复核本用例前提")
            for nid in load_images:
                self.assertNotIn(
                    nid, consumers,
                    f"{name} 的 LoadImage {nid} 有消费者了：模板真能吃参考图，"
                    "请改声明（modes/ref_slots/fields）而不是删这条断言")


class Krea2Seedvr2TilingTests(unittest.TestCase):
    """krea2 两模板的 SeedVR2 尾段分块参数与独立 SeedVR2 模板对齐。

    scene 实机挂在节点 109 VAEEncodeTiled；character 同段没挂只是因为
    它的保存节点不消费 SeedVR2 输出、整条分支不执行。两模板 109/111
    的 overlap 都应与独立模板一致，config locked 必须同步
    （enforce_locked 会把 locked 值写回工作流）。
    """

    def test_overlap_matches_standalone_seedvr2_template(self):
        standalone = _load(CANVAS / "IMG-Upscale-VOSR2-SeedVR2.json")
        want = {standalone["11"]["inputs"]["overlap"],
                standalone["15"]["inputs"]["overlap"]}
        self.assertEqual(len(want), 1, "独立模板编/解码 overlap 不一致")
        want = want.pop()
        for name in ("scene", "character"):
            workflow = _load(CANVAS / f"IMG-Krea2-{name}.json")
            config = _load(CANVAS / f"IMG-Krea2-{name}.config.json")
            for node_id in ("109", "111"):
                self.assertEqual(workflow[node_id]["inputs"]["overlap"], want,
                                 f"{name} 节点 {node_id}")
                locked = [row["value"] for row in config["locked"]
                          if row["node"] == node_id and row["input"] == "overlap"]
                self.assertEqual(locked, [want],
                                 f"{name} config locked {node_id}.overlap 未同步")


if __name__ == "__main__":
    unittest.main(verbosity=2)
