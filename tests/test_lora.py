# -*- coding: utf-8 -*-
"""自定义 LoRA（app/lora_lib.py + app/lora_inject.py）的判定用例。

这一层出错的形态都很安静，所以每条判定都得钉住：

- **插错位置**：H3 的 model 链是 ``UNETLoader → LoraLoaderModelOnly(加速) →
  ModelAttentionBackend → 采样器``，每一环只被引用一次。按「被引用最多」挑落点会
  插到注意力后端之后 —— 画面不报错但明显不对。这里钉「洛在最后一个 LoRA 之后、
  处理层之前」。
- **挂两遍**：模板自带的加速 LoRA 与用户选的同名权重各插一次，强度翻倍、画面糊，
  日志里一个错都没有。这里钉「同名跳过」。
- **静默丢**：超过 3 条悄悄截断 = 用户以为全挂上了。这里钉「400 说清超了几个」。
- **clip 被改坏**：只改 model 接线、不动 clip/vae —— 把 clip 一起改掉会让文本编码
  断链，是「LoRA 生效了但画面全错」的经典成因。
- **名字没过清单**：把 ComfyUI 不认识的名字塞进图 = 任务 200 + 执行端报不存在。
  离线（清单为空）时反而不能拦，那是「没开 ComfyUI 就不许建任务」。

全是纯函数与临时目录用例，不联网、不起服务。运行：
  python tests/test_lora.py
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))


def read(rel: str) -> str:
    return (ROOT / rel).read_text(encoding="utf-8")

if not os.environ.get("SIMPLE_DATA_DIR"):
    _TEMP_ROOT = Path(tempfile.mkdtemp(prefix="lora_test_"))
    os.environ["SIMPLE_HOME"] = ""
    os.environ["SIMPLE_DATA_DIR"] = str(_TEMP_ROOT / "data")
    os.environ["SIMPLE_CANVAS_DIR"] = str(_TEMP_ROOT / "data" / "canvases")
    os.environ["SIMPLE_LORA_DIRS"] = ""

from app import lora_inject, lora_lib  # noqa: E402
from app import longform, longform_plan  # noqa: E402

ENUM = ["combat/H3_Combat_V2.safetensors",
        "H3_speed_slider_1.1.safetensors",
        "style/胶片.safetensors"]


def known_names() -> list[str]:
    return list(ENUM)


def known_resolve(value: str) -> str:
    """与 lora_lib.resolve 同口径的最小实现：去分隔符差异后精确命中。"""
    text = str(value or "").strip().replace("/", "\\").lower()
    for item in ENUM:
        if item.replace("/", "\\").lower() == text:
            return item
    return ""


class OfflineNames:
    """ComfyUI 在线、清单里只有 ENUM 这几条的环境（patch 掉真实扫描）。"""

    def __enter__(self):
        self._names = mock.patch.object(lora_lib, "names", side_effect=known_names)
        self._resolve = mock.patch.object(lora_lib, "resolve", side_effect=known_resolve)
        self._lookup = mock.patch.object(lora_lib, "lookup", return_value=None)
        self._names.start()
        self._resolve.start()
        self._lookup.start()
        return self

    def __exit__(self, *exc):
        self._lookup.stop()
        self._resolve.stop()
        self._names.stop()
        return False


def chain_workflow() -> dict:
    """H3 形态的最小链：加载器 → 加速 LoRA → 注意力后端 → 采样器。

    clip 接线故意留着，用来断言「只改 model、不动 clip」。
    """
    return {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "base.safetensors"}},
        "2": {"class_type": "LoraLoaderModelOnly",
              "inputs": {"model": ["1", 0], "lora_name": "H3_speed_slider_1.1.safetensors",
                         "strength_model": 1.0}},
        "3": {"class_type": "ModelAttentionBackend",
              "inputs": {"model": ["2", 0], "clip": ["9", 0]}},
        "9": {"class_type": "CLIPLoader", "inputs": {"clip_name": "te.safetensors"}},
        "4": {"class_type": "KSampler",
              "inputs": {"model": ["3", 0], "clip": ["9", 0], "seed": 1, "steps": 4}},
    }


class CollectTests(unittest.TestCase):
    """从节点 / 请求里取 LoRA：新字段优先、旧字段兜底、上限报错。"""

    def test_new_field_wins_over_legacy(self):
        rows = lora_inject.collect(
            {"loras": [{"name": "B.safetensors", "strength": 0.6}],
             "loraName": "A.safetensors", "loraStrength": 1.2})
        self.assertEqual(rows, [{"name": "B.safetensors", "strength": 0.6, "clip": None}])

    def test_legacy_single_field_still_works(self):
        """老画布上存过的 loraName 不能因为新字段上线就哑掉。"""
        rows = lora_inject.collect({"loraName": "A.safetensors", "loraStrength": 0.55})
        self.assertEqual(rows, [{"name": "A.safetensors", "strength": 0.55, "clip": None}])

    def test_payload_beats_node(self):
        rows = lora_inject.collect({"loras": [{"name": "node.safetensors"}]},
                                   {"loras": [{"name": "payload.safetensors"}]})
        self.assertEqual([row["name"] for row in rows], ["payload.safetensors"])

    def test_blank_names_dropped(self):
        rows = lora_inject.collect({"loras": [{"name": "  "}, {}, {"name": ""},
                                             {"lora": "A.safetensors"}]})
        self.assertEqual([row["name"] for row in rows], ["A.safetensors"])

    def test_strength_clamped_and_defaulted(self):
        rows = lora_inject.collect({"loras": [
            {"name": "a", "strength": 9}, {"name": "b", "strength": -3},
            {"name": "c", "strength": "abc"}]})
        self.assertEqual([row["strength"] for row in rows],
                         [lora_inject.STRENGTH_MAX, lora_inject.STRENGTH_MIN,
                          lora_inject.DEFAULT_STRENGTH])

    def test_over_limit_raises_instead_of_truncating(self):
        # 2026-12-27：上限 3 → 5（动作类 LoRA 常要成套叠，留足余量）
        raw = {"loras": [{"name": f"n{i}.safetensors"} for i in range(lora_inject.MAX_LORAS + 1)]}
        with self.assertRaises(lora_inject.LoraError) as ctx:
            lora_inject.collect(raw)
        self.assertEqual(ctx.exception.code, "too_many")
        self.assertIn(f"最多挂 {lora_inject.MAX_LORAS} 个", ctx.exception.message)

    def test_five_loras_fit_for_action_stack(self):
        """5 路动作组合（动作/战斗/交互/修复/风格）必须放得下，第 6 条才拒绝。"""
        names = ["WushuActionV7.safetensors", "H3_Combat_V2.safetensors",
                 "H3_Fight_Flow_V1.safetensors", "Motion_Repair_V2.safetensors",
                 "90sHKWuxiaStyle.safetensors"]
        rows = lora_inject.collect({"loras": [{"name": n, "strength": 0.5} for n in names]})
        self.assertEqual([r["name"] for r in rows], names)
        with self.assertRaises(lora_inject.LoraError):
            lora_inject.collect({"loras": [{"name": f"n{i}.safetensors"} for i in range(6)]})


class ApplyTests(unittest.TestCase):
    """把 LoRA 链插进工作流：落点、顺序、接线、去重。"""

    def test_appends_after_last_lora_not_after_attention_backend(self):
        """回归：按「被引用最多」挑落点会插到注意力后端之后，LoRA 就绕过了后端。"""
        wf = chain_workflow()
        with OfflineNames():
            report = lora_inject.apply(wf, [{"name": "combat/H3_Combat_V2.safetensors",
                                             "strength": 0.7}])
        node_id = report["applied"][0]["node_id"]
        # 新节点接在「加速 LoRA(2)」之后，而不是注意力后端(3)之后
        self.assertEqual(wf[node_id]["inputs"]["model"], ["2", 0])
        # 吃 2 的是注意力后端(3)：改接链尾，于是链变成 4 → 3 → 新节点 → 2，
        # 也就是 LoRA 叠在加速器之后、处理层之前
        self.assertEqual(wf["3"]["inputs"]["model"], [node_id, 0])
        # 采样器仍然吃注意力后端的输出，一根都没动
        self.assertEqual(wf["4"]["inputs"]["model"], ["3", 0])

    def test_two_loras_are_chained_in_order(self):
        wf = chain_workflow()
        with OfflineNames():
            report = lora_inject.apply(wf, [
                {"name": "combat/H3_Combat_V2.safetensors", "strength": 0.8},
                {"name": "style/胶片.safetensors", "strength": 0.6}])
        first, second = [row["node_id"] for row in report["applied"]]
        self.assertEqual(wf[first]["inputs"]["model"], ["2", 0])
        self.assertEqual(wf[second]["inputs"]["model"], [first, 0])
        self.assertEqual(wf["3"]["inputs"]["model"], [second, 0])
        self.assertEqual(wf["4"]["inputs"]["model"], ["3", 0])
        self.assertEqual([row["mode"] for row in report["applied"]],
                         ["appended", "appended"])

    def test_clip_and_vae_links_untouched(self):
        """只改 model：clip/vae 一起改掉会让文本编码断链（LoRA 生效但画面全错）。"""
        wf = chain_workflow()
        with OfflineNames():
            lora_inject.apply(wf, [{"name": "combat/H3_Combat_V2.safetensors"}])
        self.assertEqual(wf["4"]["inputs"]["clip"], ["9", 0])
        self.assertEqual(wf["3"]["inputs"]["clip"], ["9", 0])

    def test_declared_slot_reused_instead_of_appending(self):
        """目录声明了 base_lora 槽：第一条写进那个节点（模板留给用户的空位）。"""
        wf = chain_workflow()
        with OfflineNames():
            report = lora_inject.apply(
                wf, [{"name": "combat/H3_Combat_V2.safetensors", "strength": 0.65},
                     {"name": "style/胶片.safetensors", "strength": 0.4}],
                declared={"lora": "2"})
        applied = report["applied"]
        self.assertEqual(applied[0]["mode"], "declared")
        self.assertEqual(applied[0]["node_id"], "2")
        self.assertEqual(wf["2"]["inputs"]["lora_name"], "combat/H3_Combat_V2.safetensors")
        self.assertEqual(wf["2"]["inputs"]["strength_model"], 0.65)
        # 第二条才追加，接在槽节点之后
        self.assertEqual(wf[applied[1]["node_id"]]["inputs"]["model"], ["2", 0])
        # 吃槽节点(2)的注意力后端(3)改接到链尾，采样器不动
        self.assertEqual(wf["3"]["inputs"]["model"], [applied[1]["node_id"], 0])
        self.assertEqual(wf["4"]["inputs"]["model"], ["3", 0])

    def test_declared_slot_alone_does_not_rewire(self):
        """一条且落在槽里：接线一根不动（模板原本就是这条路）。"""
        wf = chain_workflow()
        before = {key: dict((body.get("inputs") or {})) for key, body in wf.items()}
        with OfflineNames():
            lora_inject.apply(wf, [{"name": "combat/H3_Combat_V2.safetensors"}],
                              declared={"lora": "2"})
        self.assertEqual(len(wf), len(before))
        self.assertEqual(wf["4"]["inputs"]["model"], before["4"]["model"])

    def test_same_name_already_in_graph_is_skipped(self):
        """同一个权重挂两遍 = 强度翻倍、画面糊，而且没人看得出原因。"""
        wf = chain_workflow()
        with OfflineNames():
            report = lora_inject.apply(
                wf, [{"name": "H3_speed_slider_1.1.safetensors", "strength": 0.9}])
        self.assertEqual(report["applied"], [])
        self.assertEqual(len(report["skipped"]), 1)
        self.assertEqual(len(wf), 5)

    def test_unknown_name_rejected_when_comfy_is_online(self):
        with OfflineNames():
            with self.assertRaises(lora_inject.LoraError) as ctx:
                lora_inject.apply(chain_workflow(), [{"name": "H3_Fight_Flow_V1.safetensors"}])
        self.assertEqual(ctx.exception.code, "lora_unknown")
        self.assertIn("ComfyUI", ctx.exception.message)
        self.assertEqual(ctx.exception.detail()["names"], ["H3_Fight_Flow_V1.safetensors"])

    def test_offline_does_not_block(self):
        """ComfyUI 离线时清单为空：任何名字都校验不了，硬拦等于「没开 ComfyUI 就不许建任务」。"""
        wf = chain_workflow()
        with mock.patch.object(lora_lib, "names", return_value=[]):
            report = lora_inject.apply(wf, [{"name": "any\\whatever.safetensors"}])
        self.assertEqual(len(report["applied"]), 1)

    def test_no_model_chain_is_skipped_not_fatal(self):
        """语音 / 合成台这类没有 model 链的模板：所有节点都能挂 LoRA（2026-12-22），
        提交不能因此 400 —— 记 skipped(no_model_chain)，工作流原样照跑。"""
        wf = {"1": {"class_type": "SaveImage", "inputs": {"images": ["2", 0]}},
              "2": {"class_type": "VAEDecode", "inputs": {"samples": ["3", 0]}}}
        before = {key: dict(body) for key, body in wf.items()}
        with OfflineNames():
            report = lora_inject.apply(
                wf, [{"name": "combat/H3_Combat_V2.safetensors", "strength": 0.8}])
        self.assertEqual(report["applied"], [])
        self.assertEqual(report["skipped"][0]["reason"], "no_model_chain")
        self.assertEqual(report["skipped"][0]["name"],
                         "combat/H3_Combat_V2.safetensors")
        self.assertEqual(wf, before)

    def test_multi_chain_picks_main_generation_chain_deterministically(self):
        """多条 model 链时挂「LoRA 最多的主生成链」，不能随机挂到超分链。

        2026-12-12 用户报「额外 LoRA 选了水墨风却没用」：KREA2 人物资产流有
        3 条 model 链 —— raw→一采、turbo→风格 LoRA→二采（真正出图）、
        SeedVR2 超分。旧实现从无序 set 取 roots[0]，跨进程哈希随机，实测同一份
        工作流 5 次落到 182/112/220 三个不同节点；挂到超分链风格就完全失效。
        这里钉：选 LoRA 最多的那条链、落在它的链尾 LoRA 之后，且反复调用稳定。
        """
        wf = {
            # 链 A：一采（1 个 LoRA），中间产物
            "169": {"class_type": "UNETLoader", "inputs": {"unet_name": "krea2_raw.safetensors"}},
            "182": {"class_type": "LoraLoaderModelOnly",
                    "inputs": {"model": ["169", 0], "lora_name": "refusal.safetensors"}},
            "161": {"class_type": "KSamplerAdvanced", "inputs": {"model": ["182", 0]}},
            # 链 B：二采（2 个 LoRA）= 最终出图链
            "120": {"class_type": "UNETLoader", "inputs": {"unet_name": "krea2_turbo.safetensors"}},
            "219": {"class_type": "LoraLoaderModelOnly",
                    "inputs": {"model": ["120", 0], "lora_name": "body.safetensors"}},
            "220": {"class_type": "LoraLoaderModelOnly",
                    "inputs": {"model": ["219", 0], "lora_name": "style.safetensors"}},
            "162": {"class_type": "KSamplerAdvanced", "inputs": {"model": ["220", 0]}},
            # 链 C：超分（0 个 LoRA），挂上去风格就白费
            "112": {"class_type": "UNETLoader", "inputs": {"unet_name": "seedvr2.safetensors"}},
            "110": {"class_type": "KSampler", "inputs": {"model": ["112", 0]}},
            "117": {"class_type": "SeedVR2Conditioning", "inputs": {"model": ["112", 0]}},
        }
        links = lora_inject._model_consumers(wf)
        # 反复调用必须稳定（旧实现这里会随进程哈希漂移）
        tails = {lora_inject._chain_tail(wf, links) for _ in range(30)}
        self.assertEqual(tails, {"220"})
        with OfflineNames():
            report = lora_inject.apply(
                wf, [{"name": "combat/H3_Combat_V2.safetensors", "strength": 1.0}])
        new_id = report["applied"][0]["node_id"]
        # 新 LoRA 叠在二采链尾，采样器 162 改成吃它；一采/超分链一根不动
        self.assertEqual(wf[new_id]["inputs"]["model"], ["220", 0])
        self.assertEqual(wf["162"]["inputs"]["model"], [new_id, 0])
        self.assertEqual(wf["161"]["inputs"]["model"], ["182", 0])
        self.assertEqual(wf["110"]["inputs"]["model"], ["112", 0])
        self.assertEqual(wf["117"]["inputs"]["model"], ["112", 0])

    def test_no_lora_multichain_prefers_chain_with_sampler(self):
        """两条链都没有 LoRA 时，挂到带 KSampler 的扩散链，不是像素超分链。

        内置 VOSR2+SeedVR2 超分模板：链 A=5(VOSR2ModelLoader)→6(VOSR2Upscale)
        没有采样器；链 B=12(UNETLoader)→13/14(KSamplerAdvanced) 才是扩散链。
        LoRA 是扩散权重，挂到链 A 等于白挂。旧实现随机挑，第一版修复按节点号
        tie-break 会落到 5，这里钉死必须落 12。
        """
        wf = {
            "5": {"class_type": "VOSR2ModelLoader", "inputs": {"unet_name": "VOSR2"}},
            "6": {"class_type": "VOSR2Upscale", "inputs": {"model": ["5", 0]}},
            "12": {"class_type": "UNETLoader", "inputs": {"unet_name": "seedvr2.safetensors"}},
            "13": {"class_type": "SeedVR2Conditioning", "inputs": {"model": ["12", 0]}},
            "14": {"class_type": "KSamplerAdvanced", "inputs": {"model": ["12", 0]}},
        }
        links = lora_inject._model_consumers(wf)
        tails = {lora_inject._chain_tail(wf, links) for _ in range(30)}
        self.assertEqual(tails, {"12"})
        with OfflineNames():
            report = lora_inject.apply(
                wf, [{"name": "combat/H3_Combat_V2.safetensors", "strength": 0.8}])
        new_id = report["applied"][0]["node_id"]
        self.assertEqual(wf[new_id]["inputs"]["model"], ["12", 0])
        self.assertEqual(wf["14"]["inputs"]["model"], [new_id, 0])
        self.assertEqual(wf["6"]["inputs"]["model"], ["5", 0])  # 像素超分链不动

    def test_builtin_lists_template_loras_with_strength(self):
        """`builtin()` 扫出模板自带的 LoRA（名字+强度+节点号），按节点号排序。

        用户叠自己的风格 LoRA「没效果」，多半是模板里本来有一条风格 LoRA 盖着它
        （KREA2 人物流的 220 = 风情万种 0.65）。先摆出来，问题一眼可见。
        """
        wf = {
            "219": {"class_type": "LoraLoaderModelOnly",
                    "inputs": {"model": ["1", 0], "lora_name": "body.safetensors",
                               "strength_model": 1.0}},
            "220": {"class_type": "LoraLoaderModelOnly",
                    "inputs": {"model": ["219", 0], "lora_name": "style.safetensors",
                               "strength_model": 0.65}},
            "999": {"class_type": "LoraLoader",
                    "inputs": {"model": ["220", 0], "lora_name": "combo.safetensors",
                               "strength_model": 0.9, "clip": ["9", 0],
                               "strength_clip": 0.9}},
        }
        rows = lora_inject.builtin(wf)
        self.assertEqual([row["node"] for row in rows], ["219", "220", "999"])
        self.assertEqual([row["name"] for row in rows],
                         ["body.safetensors", "style.safetensors", "combo.safetensors"])
        self.assertEqual([row["strength"] for row in rows], [1.0, 0.65, 0.9])

    def test_retarget_row_tunes_builtin_strength_without_appending(self):
        """带 node 的行 = 调自带 LoRA 的强度：改那个节点，不插新节点、不占路数。

        「先调低自带的、再叠自己的」是排查「我的 LoRA 没效果」的正路 ——
        两种行混在同一份 `loras` 里，执行层一次处理完。
        """
        wf = chain_workflow()
        with OfflineNames():
            report = lora_inject.apply(wf, [
                {"name": "style/胶片.safetensors", "strength": 0.3, "node": "2"},
                {"name": "combat/H3_Combat_V2.safetensors", "strength": 1.0}])
        modes = {row["mode"] for row in report["applied"]}
        self.assertEqual(modes, {"retuned", "appended"})
        self.assertEqual(wf["2"]["inputs"]["strength_model"], 0.3)  # 自带强度被调低
        appended = [row for row in report["applied"] if row["mode"] == "appended"][0]
        new_id = appended["node_id"]
        self.assertEqual(wf[new_id]["inputs"]["model"], ["2", 0])  # 追加仍叠在自带之后
        self.assertEqual(wf["3"]["inputs"]["model"], [new_id, 0])

    def test_retarget_unknown_node_is_skipped_not_fatal(self):
        """node 指向不存在/非 LoRA 节点：跳过并说明，不炸整个任务。"""
        wf = chain_workflow()
        with OfflineNames():
            report = lora_inject.apply(
                wf, [{"name": "style/胶片.safetensors", "strength": 0.5, "node": "4"}])
        self.assertEqual(report["applied"], [])
        self.assertEqual(report["skipped"][0]["reason"], "node_not_lora")
        self.assertEqual(wf["4"]["inputs"]["model"], ["3", 0])  # 原接线一根没动

    def test_retarget_rows_do_not_count_against_append_limit(self):
        """上限只数真正追加的：调自带强度不加载新权重，不该占额外名额。"""
        wf = chain_workflow()
        rows = [{"name": "style/胶片.safetensors", "strength": 0.1 + i * 0.1,
                 "node": "2"} for i in range(3)]
        rows.append({"name": "combat/H3_Combat_V2.safetensors", "strength": 0.8})
        collected = lora_inject.collect({}, {"loras": rows})
        self.assertEqual(len(collected), 4)  # 3 条调自带 + 1 条追加，不 400
        with OfflineNames():
            report = lora_inject.apply(wf, collected)
        self.assertEqual(len([r for r in report["applied"] if r["mode"] == "retuned"]), 3)
        self.assertEqual(len([r for r in report["applied"] if r["mode"] == "appended"]), 1)


class LibraryTests(unittest.TestCase):
    """目录扫描 + 与 ComfyUI 枚举对齐（lora_lib 只有一份真相：object_info）。"""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="lora_lib_"))
        (self.tmp / "combat").mkdir()
        (self.tmp / "combat" / "H3_Combat_V2.safetensors").write_bytes(b"x" * 16)
        (self.tmp / "胶片.safetensors").write_bytes(b"x" * 8)
        (self.tmp / "notes.txt").write_text("not a weight", encoding="utf-8")
        self.old_env = os.environ.get("SIMPLE_LORA_DIRS")
        os.environ["SIMPLE_LORA_DIRS"] = str(self.tmp)
        lora_lib.save([])          # 清掉界面里存过的目录，回落到环境变量
        lora_lib.invalidate()

    def tearDown(self):
        if self.old_env is None:
            os.environ.pop("SIMPLE_LORA_DIRS", None)
        else:
            os.environ["SIMPLE_LORA_DIRS"] = self.old_env
        lora_lib.save([])
        lora_lib.invalidate()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_walk_collects_weights_only(self):
        files = lora_lib._walk(self.tmp)
        names = sorted(item.name for item in files)
        self.assertEqual(names, ["H3_Combat_V2.safetensors", "胶片.safetensors"])

    def test_rel_path_uses_backslash_like_comfy(self):
        self.assertEqual(lora_lib._rel_of(self.tmp / "combat" / "H3_Combat_V2.safetensors",
                                         self.tmp),
                         "combat\\H3_Combat_V2.safetensors")

    def test_align_by_exact_rel_then_by_unique_basename(self):
        enum = ["combat\\H3_Combat_V2.safetensors", "移动盘\\胶片.safetensors"]
        index = {item.lower(): item for item in enum}
        by_base: dict[str, list[str]] = {}
        for item in enum:
            by_base.setdefault(item.rsplit("\\", 1)[-1].lower(), []).append(item)
        # 相对路径直接命中
        self.assertEqual(lora_lib._align("combat\\H3_Combat_V2.safetensors", index, by_base),
                         "combat\\H3_Combat_V2.safetensors")
        # 目录结构不同、但文件名在枚举里唯一 → 认成同一个文件
        self.assertEqual(lora_lib._align("胶片.safetensors", index, by_base),
                         "移动盘\\胶片.safetensors")

    def test_library_marks_unmounted_files_as_not_loadable(self):
        with mock.patch.object(lora_lib, "_enum_names", return_value=["combat\\H3_Combat_V2.safetensors"]):
            lora_lib.invalidate()
            data = lora_lib.library(fresh=True)
        by_label = {row["label"]: row for row in data["items"]}
        self.assertTrue(by_label["H3_Combat_V2"]["loadable"])
        # 枚举里没有的那条：列出来但标不可用，并说明原因 —— 不能装作能用
        self.assertFalse(by_label["胶片"]["loadable"])
        self.assertIn("models/loras", by_label["胶片"]["reason"])
        self.assertEqual(data["comfy"], {"online": True, "names": 1})

    def test_groups_follow_fixed_order(self):
        with mock.patch.object(lora_lib, "_enum_names",
                               return_value=["combat\\H3_Combat_V2.safetensors",
                                             "style\\moody_film.safetensors",
                                             "turbo_4step.safetensors"]):
            lora_lib.invalidate()
            data = lora_lib.library(fresh=True)
        order = [group["id"] for group in data["groups"]]
        # 固定顺序由业务方定：动作 / 角色 / 风格 / 画质 / 编辑 / 加速 / 其它。
        # 末尾的「其它」是磁盘上有、枚举里没有的那条（胶片），未挂载也照样列出来。
        self.assertEqual(order, ["动作", "风格", "加速", "其它"])
        self.assertEqual(data["total"], len(data["items"]))

    def test_tag_of_uses_stems_not_substrings(self):
        # 「万物移除」不能被 move 抓成动作：编辑类先判
        self.assertEqual(lora_lib._tag_of("anyRemove_x.safetensors"), "编辑")
        self.assertEqual(lora_lib._tag_of("H3_Combat_V2.safetensors"), "动作")
        self.assertEqual(lora_lib._tag_of("H3_speed_slider_1.1.safetensors"), "动作")
        self.assertEqual(lora_lib._tag_of("turbo_4step.safetensors"), "加速")
        self.assertEqual(lora_lib._tag_of("胶片.safetensors"), "其它")

    def test_save_limit_and_source(self):
        lora_lib.save([str(self.tmp)])
        self.assertEqual(lora_lib.configured()["source"], "file")
        with self.assertRaises(ValueError):
            lora_lib.save([f"C:/nope/{index}" for index in range(9)])
        # 空列表 = 回落到「跟随默认 / 环境变量」，不是「一个目录都不扫」
        lora_lib.save([])
        self.assertEqual(lora_lib.configured()["source"], "env")

    def test_resolve_normalizes_separators_and_case(self):
        with mock.patch.object(lora_lib, "_enum_names",
                               return_value=["combat\\H3_Combat_V2.safetensors"]):
            lora_lib.invalidate()
            self.assertEqual(lora_lib.resolve("COMBAT/h3_combat_v2.safetensors"),
                             "combat\\H3_Combat_V2.safetensors")
            self.assertEqual(lora_lib.resolve("nope.safetensors"), "")


class DescribeTests(unittest.TestCase):
    def test_summary_drops_directories(self):
        text = lora_inject.describe([{"name": "combat\\H3_Combat_V2.safetensors",
                                      "strength": 0.8}])
        self.assertEqual(text, "H3_Combat_V2.safetensors(0.8)")
        self.assertEqual(lora_inject.describe([]), "")


class LongformLoraTests(unittest.TestCase):
    """长视频额外 LoRA：job 级账目（建 job / 改稿 / 段提交）+ 导演台入口。"""

    def test_validate_checks_only_appended_rows(self):
        """调模板自带 LoRA 的行（带 node）不校验名字；追加行必须过清单。"""
        with OfflineNames():
            rows = lora_inject.validate([
                {"name": "combat/H3_Combat_V2.safetensors", "strength": 0.8},
                {"name": "model-weights-9.safetensors", "strength": 0.5, "node": "145"}])
            self.assertEqual([row["strength"] for row in rows], [0.8, 0.5])
            self.assertEqual(rows[1]["node"], "145")
            with self.assertRaises(lora_inject.LoraError) as ctx:
                lora_inject.validate([{"name": "nope.safetensors", "strength": 0.8}])
            self.assertEqual(ctx.exception.code, "lora_unknown")

    def test_norm_job_loras_clamps_and_rejects_bad_name(self):
        with OfflineNames():
            rows = longform._norm_job_loras(
                {"loras": [{"name": "combat/H3_Combat_V2.safetensors", "strength": 9}]})
        self.assertEqual(rows, [{"name": "combat/H3_Combat_V2.safetensors",
                                 "strength": lora_inject.STRENGTH_MAX, "clip": None}])
        with OfflineNames():
            with self.assertRaises(longform.LongformError) as ctx:
                longform._norm_job_loras({"loras": [{"name": "nope.safetensors"}]})
        self.assertIn("LoRA 用不了", str(ctx.exception))
        with self.assertRaises(longform.LongformError) as ctx2:
            longform._norm_job_loras({"loras": [{"name": f"n{i}.safetensors"}
                                               for i in range(lora_inject.MAX_LORAS + 1)]})
        self.assertIn(f"最多挂 {lora_inject.MAX_LORAS} 个", str(ctx2.exception))

    def test_apply_edit_stores_loras_and_is_idempotent(self):
        job = {"status": "done", "prompt": "p", "total_seconds": 5.0,
               "segments": [{"index": 1, "segmentId": "seg_a", "start": 0, "end": 5,
                             "duration": 5, "status": "succeeded", "prompt": "p",
                             "video_file": "a.mp4"}]}
        patch = {"loras": [{"name": "combat/H3_Combat_V2.safetensors", "strength": 0.7}]}
        with OfflineNames():
            first = longform_plan.apply_edit(job, patch)
            self.assertTrue(first["changed"])
            self.assertEqual(job["loras"][0]["name"], "combat/H3_Combat_V2.safetensors")
            self.assertEqual(job["loras"][0]["strength"], 0.7)
            second = longform_plan.apply_edit(job, patch)
            self.assertFalse(second["changed"])       # 同值不重复标改动
            cleared = longform_plan.apply_edit(job, {"loras": []})
        self.assertTrue(cleared["changed"])
        self.assertEqual(job["loras"], [])

    def test_submit_segment_passes_loras_in_payload(self):
        job = {"workflows": {"first": "canvas/WF-13-h3-lossless-canvas.json",
                             "continuations": []},
               "loras": [{"name": "combat/H3_Combat_V2.safetensors",
                          "strength": 0.8, "clip": None}],
               "prompt": "", "segment_prompts": [], "recipe_id": "h3-multiref",
               "aspect_ratio": "16:9 (Widescreen)", "megapixels": 0.7, "channel_id": ""}
        seg = {"index": 1, "duration": 5.0, "seed": -1, "prompt": "p"}
        captured = {}

        def fake_submit(payload):
            captured.update(payload)
            return {"task_id": "t1"}

        with mock.patch.object(longform, "template_for_segment",
                               return_value={"workflow": "canvas/WF-13-h3-lossless-canvas.json",
                                             "cfg": {}, "window": {}}), \
             mock.patch.object(longform, "_param_names",
                               return_value={"prompt": "prompt", "duration": "duration_seconds",
                                             "seed": "seed", "aspect_ratio": "aspect_ratio",
                                             "megapixels": "megapixels"}), \
             mock.patch.object(longform.procutil, "ffmpeg_exe", return_value="ffmpeg"), \
             mock.patch("app.resource_spec.build_request",
                        return_value={"body": {"workflow_json": "x", "type": "t", "params": {}},
                                      "missing": []}), \
             mock.patch("app.gen_api.submit", side_effect=fake_submit):
            longform._submit_segment(job, seg, 1, 1, "", [], "", lambda note: None)
        self.assertEqual(captured["loras"], job["loras"])
        self.assertEqual(seg["task_id"], "t1")

    def test_director_and_picker_wire_longform_loras(self):
        picker = (ROOT / "static" / "js" / "canvas-lora-picker.js").read_text(
            encoding="utf-8", errors="replace")
        self.assertIn("'longform'", picker)
        # 所有节点都能挂：不再按 type 白名单 / nodeKind=asset 挡；模型反查走统一菜单
        self.assertNotIn("LORA_TYPES", picker)
        self.assertIn("cmm.modelForNode(node)", picker)
        director = (ROOT / "static" / "js" / "canvas-longform-director.js").read_text(
            encoding="utf-8", errors="replace")
        self.assertIn('data-lfd="lora-toggle"', director)
        self.assertIn("body.loras = (P && typeof P.lorasOf === 'function')", director)
        self.assertIn("P.html(n)", director)
        longform_js = (ROOT / "static" / "js" / "canvas-longform.js").read_text(
            encoding="utf-8", errors="replace")
        self.assertIn("body.loras = (loraPick", longform_js)


class CanvasGateTests(unittest.TestCase):
    """画布侧 LoRA 判定的行为用例（补丁层 canvas-model-menu.js）。

    2026-12-10 用户：「comfyui工作流以及远程comfyui都需要lora，其他厂商的不需要
    lora，你搞反了」。修之前的形态正好两头都错：豆包 / 厂商模型的画布节点照样
    显示「额外 LoRA」块（不该有的有）；本地 AI 应用挂画布时选的 LoRA 在
    rewrite 重建 payload 的通道里静默丢失（该有的没有）。

    判定只认数据不认节点类型：本地 ComfyUI 工作流（provider=h3/comfy-local，
    或 source_kind=builtin/local/imported）才有本地权重；远程 ComfyUI 的
    provider 同样是 comfy-local，只是执行端不同，天然放行。这里不启浏览器，
    借 test_e2e 的「__cmmTest 导出点注入」模式在 node 里真跑 loraAllowed。
    """

    def test_canvas_lora_gate_by_provider(self):
        """provider 口径：本地/远程 ComfyUI 与内置/导入模板放行，厂商模型挡掉。"""
        if not shutil.which("node"):
            self.skipTest("本机没有 node，行为用例跳过")
        script = r"""
        const fs = require('fs'), vm = require('vm'), assert = require('assert');
        const src = fs.readFileSync(process.argv[1], 'utf8');
        const cut = src.replace('  window.__cmm = {',
          '  window.__cmmTest = { loraAllowed, modelForNode, state };\n'
          + '  window.__cmm = {');
        if (cut === src) throw new Error('canvas-model-menu.js 结构变了：找不到 __cmm 导出点');

        const noop = function () {};
        const sandbox = {
          window: { __h3: { defaults: function () { return { video: '' }; } },
            TingyinDOM: { esc: function (t) { return String(t); },
              escNoQuote: function (t) { return String(t); } } },
          document: {
            readyState: 'loading', addEventListener: noop,
            querySelector: function () { return null; },
            querySelectorAll: function () { return []; },
            getElementById: function () { return null; },
            createElement: function () { return { classList: { add: noop, remove: noop },
              addEventListener: noop, style: {}, dataset: {} }; }
          },
          localStorage: { getItem: function () { return null; }, setItem: noop },
          fetch: function () { return Promise.resolve({ json: function () {
            return Promise.resolve({ models: [] }); } }); },
          setTimeout: setTimeout, clearTimeout: clearTimeout, console: console
        };
        vm.createContext(sandbox);
        vm.runInContext(cut, sandbox);
        const api = sandbox.window.__cmmTest;

        api.state.models = [
          { id: 'builtin/h3-lossless', source_kind: 'builtin',
            provider: 'comfy-local', workflow: 'canvas/WF-13-h3-lossless-canvas.json' },
          { id: 'imported/mine', source_kind: 'imported',
            provider: 'comfy-local', workflow: 'imported/mine.json' },
          { id: 'app/local-tool', source_kind: 'local', provider: 'comfy-local' },
          { id: 'h3/engine', source_kind: 'cloud', provider: 'h3' },
          { id: 'rh-web/1', source_kind: 'cloud', provider: 'rh-web', mode: 'video' },
          { id: 'doubao/seedance', source_kind: 'cloud', provider: '', mode: 'video' }
        ];
        /* 远程 ComfyUI：provider 仍是 comfy-local（endpoint 才区分本机/云端），
           remote: 前缀走 defaultProviderOf 之外的路径也要放行——这里用目录条目锁。 */
        api.state.defaultProvider = 'comfy-local';

        const allow = [
          ['customModel', { id: 'builtin/h3-lossless' }],
          ['customModel', { id: 'imported/mine' }],
          ['customModel', { id: 'app/local-tool' }],
          ['customModel', { id: 'h3/engine' }],
          ['workflow', 'canvas/WF-13-h3-lossless-canvas.json'],
          ['imageModel', 'builtin/h3-lossless']
        ];
        allow.forEach(function (pair) {
          const node = { id: 'n1', type: 'image' };
          node[pair[0]] = pair[1];
          assert.strictEqual(api.loraAllowed(node), true,
            '本地模型不该被挡：' + pair[0] + ' ' + JSON.stringify(pair[1]));
        });

        const deny = [
          ['customModel', { id: 'rh-web/1' }],
          ['customModel', { id: 'doubao/seedance' }]
        ];
        deny.forEach(function (pair) {
          const node = { id: 'n2', type: 'minimax' };
          node[pair[0]] = pair[1];
          assert.strictEqual(api.loraAllowed(node), false,
            '厂商模型不该放行：' + JSON.stringify(pair[1]));
        });

        // 跟随默认模板（查不到条目）的节点保持有入口
        assert.strictEqual(api.loraAllowed({ id: 'n3', type: 'image' }), true);
        console.log('canvas loraAllowed OK');
        """
        proc = subprocess.run(
            ["node", "-e", script, str(ROOT / "static" / "js" / "canvas-model-menu.js")],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

    def test_can_lora_covers_all_node_types(self):
        """所有节点都能挂 LoRA（2026-12-22）：语音 / 提示词 / 文本 / 素材 / 工具 /
        长视频 / 音频节点都放行入口；只有绑了厂商通道的模型仍被挡（无本地权重）。"""
        if not shutil.which("node"):
            self.skipTest("本机没有 node，行为用例跳过")
        script = r"""
        const fs = require('fs'), vm = require('vm'), assert = require('assert');
        const menuSrc = fs.readFileSync(process.argv[1], 'utf8');
        const pickerSrc = fs.readFileSync(process.argv[2], 'utf8');
        const cut = menuSrc.replace('  window.__cmm = {',
          '  window.__cmmTest = { loraAllowed, modelForNode, state, paramsBlock };\n'
          + '  window.__cmm = {');
        if (cut === menuSrc) throw new Error('canvas-model-menu.js 结构变了：找不到 __cmm 导出点');

        const noop = function () {};
        const sandbox = {
          window: { __h3: { defaults: function () { return { video: '' }; } },
            TingyinDOM: { esc: function (t) { return String(t); },
              escNoQuote: function (t) { return String(t); } } },
          document: {
            readyState: 'loading', addEventListener: noop, removeEventListener: noop,
            querySelector: function () { return null; },
            querySelectorAll: function () { return []; },
            getElementById: function () { return null; },
            createElement: function () { return { classList: { add: noop, remove: noop },
              addEventListener: noop, style: {}, dataset: {} }; }
          },
          localStorage: { getItem: function () { return null; }, setItem: noop },
          fetch: function () { return Promise.resolve({ ok: false, json: function () {
            return Promise.resolve({ models: [], items: [] }); } }); },
          setTimeout: setTimeout, clearTimeout: clearTimeout, console: console
        };
        vm.createContext(sandbox);
        vm.runInContext(cut, sandbox);
        vm.runInContext(pickerSrc, sandbox);
        const api = sandbox.window.__cmmTest;
        const picker = sandbox.window.__loraPicker;
        assert.ok(picker && typeof picker.canLora === 'function', 'picker 没导出 canLora');

        api.state.models = [
          { id: 'builtin/krea2-character', source_kind: 'builtin',
            provider: 'comfy-local', workflow: 'canvas/WF-krea2.json' },
          { id: 'builtin/audio-voiceclone-qwen3', source_kind: 'builtin',
            provider: 'comfy-local', workflow: 'canvas/AUDIO-VoiceClone-Qwen3.json' },
          { id: 'doubao/image', source_kind: 'cloud', provider: 'doubao', mode: 'image' }
        ];
        api.state.defaultProvider = 'comfy-local';

        const all = [
          { id: 'n_image', type: 'image', nodeKind: 'gen', imageModel: 'krea2-character' },
          { id: 'n_asset', type: 'image', nodeKind: 'asset', images: ['https://x/a.png'] },
          { id: 'n_minimax', type: 'minimax', workflow: 'canvas/WF-13-h3-lossless-canvas.json' },
          { id: 'n_voice', type: 'voice', workflow: 'canvas/AUDIO-VoiceClone-Qwen3.json' },
          { id: 'n_prompt', type: 'prompt', text: 'hint' },
          { id: 'n_md', type: 'md.markdown', md: '# note' },
          { id: 'n_output', type: 'output', nodeKind: 'asset' },
          { id: 'n_compose', type: 'local.video-compose' },
          { id: 'n_longform', type: 'longform', firstWorkflow: 'canvas/WF-13-h3-lossless-canvas.json' },
          { id: 'n_audio', type: 'audio' },
          { id: 'n_custom', type: 'plugin.whatever' }
        ];
        all.forEach(function (node) {
          assert.strictEqual(picker.canLora(node), true,
            '所有节点都该能挂 LoRA：' + node.type);
        });
        // 厂商通道模型没有本地权重：仍挡掉（沿用 2026-12-10 用户口径）
        assert.strictEqual(picker.canLora(
          { id: 'n_doubao', type: 'image', customModel: { id: 'doubao/image' } }), false);

        // 参数区：没有模型的节点（文本 / 素材等）也要出 LoRA 块；厂商节点不出
        all.filter(function (n) { return n.type !== 'image' || n.nodeKind === 'asset'; })
          .forEach(function (node) {
            const blk = api.paramsBlock(node);
            assert.ok(blk && blk.loraOn && blk.html.indexOf('data-lora-block') >= 0,
              '参数区缺 LoRA 块：' + node.type);
          });
        assert.strictEqual(api.paramsBlock(
          { id: 'n_doubao', type: 'image', customModel: { id: 'doubao/image' } }), null);
        console.log('all-node canLora OK');
        """
        proc = subprocess.run(
            ["node", "-e", script,
             str(ROOT / "static" / "js" / "canvas-model-menu.js"),
             str(ROOT / "static" / "js" / "canvas-lora-picker.js")],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)


class CanvasDockLoraTests(unittest.TestCase):
    """LoRA 不占参数条：归「参数」入口（canvas-node-dock.js / canvas-model-menu.js）。

    三次口径叠起来才定稿：第一轮只放完整面板的参数区（#cmmParams）——用户找不到；
    第二轮加参数条 pill + 合并卡卡尾 ——用户「怎么每个选项里面都有 lora 了，还是和
    参数放一起吧，单独的 lora 不用了」（卡尾那段没有 [data-dd]，单组模式藏不掉，
    点比例/清晰度/数量/时长每张卡都拖着它）。定稿：**dock 一律不摆 LoRA**，
    只在画布「参数」面板的参数区作为一段出现，判定仍收口 loraAllowed。
    """

    @staticmethod
    def _dock() -> str:
        return (ROOT / "static" / "js" / "canvas-node-dock.js").read_text(
            encoding="utf-8", errors="replace")

    @staticmethod
    def _menu() -> str:
        return (ROOT / "static" / "js" / "canvas-model-menu.js").read_text(
            encoding="utf-8", errors="replace")

    def test_dock_has_no_lora_entry(self):
        js = self._dock()
        # 参数条 pill、合并卡卡尾：两处都不许再出现 —— 用户明确不要单独入口
        for bad in ("loraPill", "loraTail", 'data-ndgrp="lora"'):
            self.assertNotIn(bad, js,
                             "参数条/合并卡又把 LoRA 摆回来了（用户：单独的 LoRA 不用了）")
        # 卡尾插槽也不再带 LoRA（ndLayout 的 tail 位置留空）
        self.assertNotIn("ndLayout(secs, lora", js)

    def test_param_pill_carries_lora_entry(self):
        js = self._dock()
        # 撤掉独立入口后，「参数」那颗 pill 是 LoRA 唯一的门：
        # 没有通用参数的模板（只有比例/清晰度/数量）也要为它多摆一颗；
        # 2026-12-22 起语音 / 提示词 / 文本 / 工具 / 素材节点也要摆。
        self.assertIn("function paramPill(n, count)", js)
        self.assertIn("if (!total && !loraOk(n)) return '';", js)
        self.assertGreaterEqual(js.count("paramPill(n, 0)"), 4,
                                "视频 / 图片 / 语音 / 无档位分支没补「参数」入口，LoRA 就没有门了")
        # 判定只委托：dock 里只有这一个委托点（走 picker.canLora，不抄 provider）
        self.assertEqual(js.count("loraPicker.canLora(n)"), 1)
        self.assertIn("bare", js)

    def test_panel_renders_lora_section(self):
        menu = self._menu()
        # 唯一定义处：参数区（画布「参数」卡的参数段与右侧面板共用这一份 HTML）
        self.assertIn('cp-sec cp-lora', menu)
        self.assertIn("window.__loraPicker.bind(box, node)", menu)
        # 判定仍走唯一口径（paramsBlock 里 model 已判过非空，所以没有 model &&）
        self.assertIn("var loraOn = !!(window.__loraPicker &&", menu)
        self.assertIn("window.__loraPicker.canLora(node) && loraAllowed(node));", menu)

    def test_dock_card_binds_lora_and_submit_carries_it(self):
        """2026-12-22 全流程 P1：dock「参数」卡里选了 LoRA 却不进提交体。

        根因是 dock 调 bindParamsBox 只给容器+节点、没传 loraOn，绑定
        只认显式参数，于是选择器从未绑定、node.loras 恒空。锁两条：
        ① loraOn 未传时按 DOM 里的 LoRA 块派生绑定；
        ② legacy 提交体缺 loras 时按 snapshot 节点补齐 {name,strength}。
        """
        menu = self._menu()
        self.assertIn("if (loraOn === undefined)", menu)
        self.assertIn("box.querySelector('[data-lora-block]')", menu)
        self.assertIn("function injectNodeLoras(input, init)", menu)
        self.assertIn("body.loras = loras;", menu)
        picker = (ROOT / "static" / "js" / "canvas-lora-picker.js").read_text(
            encoding="utf-8", errors="replace")
        # 提交形状 {name, strength}，只有模板自带行才多带 node
        self.assertIn("var row = { name: name, strength: Number(item.strength || 0.8) };",
                      picker)
        self.assertIn("if (item.node) row.node = String(item.node);", picker)

    def test_gate_reuses_cmm_judgement(self):
        menu = self._menu()
        # 判定不重写：loraAllowed 只在 canvas-model-menu 定义一次（provider
        # h3/comfy-local，或 builtin/local/imported 来源），picker 经 __cmm 导出面查它
        self.assertEqual(menu.count("function loraAllowed("), 1)
        picker = (ROOT / "static" / "js" / "canvas-lora-picker.js").read_text(
            encoding="utf-8", errors="replace")
        self.assertIn("cmm.loraAllowed(node)", picker)
        dock = self._dock()
        # dock 不抄判定：loraOk 函数体里不写 provider 比较，只转调 picker.canLora。
        # （dock 别处有本地模板清单按 provider=comfy-local 筛目录，不在 LoRA 判定里。）
        start = dock.index("function loraOk(n)")
        end = dock.index("function paramPill", start)
        body = dock[start:end]
        self.assertNotIn("comfy-local", body)
        self.assertNotIn("'h3'", body)
        self.assertEqual(dock.count("loraPicker.canLora(n)"), 1)

    def test_dock_params_section_auto_binds_lora(self):
        """dock 的 bindParamsSec 只传 (box, node)：若只认第三个参数 loraOn，
        参数卡里的额外 LoRA 下拉永远只有「不使用」（用户 2026-12-22「lora加不了」）。
        bindParamsBox 必须按段内是否有 [data-lora-block] 自动判定并补选项。"""
        menu = self._menu()
        self.assertIn("typeof loraOn === 'boolean' ? loraOn", menu)
        self.assertIn("box.querySelector('[data-lora-block]')", menu)
        self.assertIn('window.__loraPicker.bind(box, node)', menu)
        self.assertIn('window.__loraPicker.paint(box)', menu)
        dock = self._dock()
        self.assertIn("window.__cmm.bindParamsBox(cpSec, live)", dock)


class WushuLoraNoPresetTests(unittest.TestCase):
    """2026-12-27 13:00 用户：「武术 LoRA 不放到内置应用，也不要预设胶囊，只给个 LoRA 目录放模型就行」。

    - workflows/_spec/lora_presets.json 与 /api/lora/presets 不存在；
    - builtin_apps 里没有 wushu / 绣春刀 应用；
    - picker 里没有预设胶囊逻辑（快捷预设/常用组合都要过，必须是模型目录选）；
    - 模型仍走 /api/lora/options（扫 LoRA 目录 + 对齐 ComfyUI 枚举）。
    """

    def test_no_preset_surface_left(self):
        self.assertFalse((ROOT / "workflows" / "_spec" / "lora_presets.json").exists())
        from app import routes_lora
        paths = [getattr(route, "path", "") for route in routes_lora.router.routes]
        self.assertNotIn("/api/lora/presets", paths)
        self.assertIn("/api/lora/options", paths)

    def test_no_wushu_builtin_app(self):
        spec = json.loads((ROOT / "workflows" / "_spec" / "builtin_apps.json")
                          .read_text(encoding="utf-8"))
        ids = {a["id"] for a in spec["apps"]}
        self.assertNotIn("builtin/wushu-lora", ids)
        self.assertNotIn("builtin/xcd-wuxia", ids)

    def test_picker_has_no_preset_ui(self):
        js = read("static/js/canvas-lora-picker.js")
        for token in ("/api/lora/presets", "data-lora-preset", "h3-lora-preset",
                      "applyPreset", "快捷预设", "常用组合"):
            self.assertNotIn(token, js, token)
        self.assertIn("/api/lora/options", js)
        css = read("static/css/canvas-lora-picker.css")
        self.assertNotIn(".h3-lora-preset", css)
        self.assertIn("var MAX_LORAS = 5", js)


if __name__ == "__main__":
    unittest.main(verbosity=2)
