# -*- coding: utf-8 -*-
"""C/D 层 · 已知 bug 的根因条件回归 + 错误路径响应契约。

C 层规则（规划 §3）：每条用例必须**构造出当时的触发条件**，而不是只断言结果正常。
已经被别处覆盖的根因不在这里重复，只留索引：

  C01–C07  `tests/test_core.py::WorkflowGeneralityTests`（本轮 7 处内置逻辑）
  C08/C09  同上（`GetVideoComponents` / 保存节点被误判成加载器）
  C10      `test_builtin_scenes.py::test_b13`（接续源挤掉参考视频编号）
  C11      `test_core.py::ParamAdapterTests`（模板遗留值被当用户输入校验）
  C12/C13  `test_builtin_scenes.py::test_b22`（多图归位）
  C14–C16  `test_builtin_slots.py` B04 / B09（占位符、`{slot,url}` 被 str()）
  C18      `test_builtin_slots.py` B10b（大种子截断）
  C22–C25  导入 / 参数面板链路，`test_e2e.py` 的导入与参数用例覆盖

D 层断言口径：**同时**断状态码语义与 `detail` 关键词。只断言「非 200」会放过
「错误原因不对」—— C11 的原始症状就是报错信息指向了错误的参数。
"""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
for extra in (ROOT, ROOT / "tests"):
    if str(extra) not in sys.path:
        sys.path.insert(0, str(extra))

import builtin_io as B  # noqa: E402
from app import workflow_spec, workflows  # noqa: E402


def _detail(payload: dict) -> str:
    """走真实的构建入口，返回错误详情（没有报错返回空串）。"""
    try:
        workflows.build_workflow(payload)
    except Exception as exc:  # noqa: BLE001 - 错误路径要的就是任意异常
        detail = getattr(exc, "detail", None)
        if callable(detail):
            detail = detail()
        detail = detail or str(exc)
        return detail if isinstance(detail, str) else json.dumps(detail, ensure_ascii=False)
    return ""


class LockedParamTests(unittest.TestCase):
    """C20：`locked` 的落点不许被任何通道覆盖。"""

    def test_c20_locked_value_cannot_be_overridden(self):
        """显式传 `locked` 的节点值必须 400，并说明它被固定了。

        真实的漏法是「面板把这几个值也画成可编辑」，用户改了看不出异常、
        实际被后端丢掉 —— 所以既要拦，也要说清是哪个参数被固定。
        """
        spec = workflow_spec.load(B.workflow_name("builtin/h3-lossless"))
        targets = [(str(item["node"]), str(item["input"]), item["value"])
                   for item in spec.get("locked") or []
                   if str(item["node"]) == "115"]
        self.assertTrue(targets, "h3-lossless 的 115 节点没有 locked 项，用例失效")
        node, field, value = targets[0]
        detail = _detail({"workflow": B.workflow_name("builtin/h3-lossless"),
                          "vars": {"prompt": "x"},
                          "params": {node: {field: (value or 0) + 32}}})
        self.assertIn("固定", detail, f"锁定值被覆盖却没报错：{detail}")
        self.assertIn(f"{node}.{field}", detail, "报错没指明是哪个落点被固定")

    def test_c20b_same_locked_value_is_not_an_error(self):
        """传回与锁定值相同的值不算越权（老前端会把固定值一起塞进 params）。"""
        spec = workflow_spec.load(B.workflow_name("builtin/h3-lossless"))
        item = next((l for l in spec.get("locked") or [] if str(l["node"]) == "115"), None)
        self.assertIsNotNone(item)
        detail = _detail({"workflow": B.workflow_name("builtin/h3-lossless"),
                          "vars": {"prompt": "x"},
                          "params": {str(item["node"]): {str(item["input"]): item["value"]}}})
        self.assertEqual("", detail)


class EnumAliasTests(unittest.TestCase):
    """C21：枚举按语义归一，不逐字比对。"""

    def test_c21_short_enum_alias_is_normalized(self):
        """`16:9` 要能归一成模板里的 `16:9 (Widescreen)`，而不是拒绝。"""
        for app_id in ("builtin/qwen21-turbo-t2i", "builtin/moss-t2i"):
            if "aspect_ratio" not in B.params_of(app_id):
                continue
            with self.subTest(app=app_id):
                workflow, _, _ = B.submit(app_id, values={"aspect_ratio": "16:9"}, prompt="x")
                self.assertIn("16:9", str(B.param_value(workflow, app_id, "aspect_ratio")))

    def test_c21b_unknown_enum_value_names_the_parameter(self):
        """不认识的枚举值要报「哪个参数 + 可选值」，别只回一句 invalid。"""
        detail = B.expect_error("builtin/qwen21-turbo-t2i",
                                values={"aspect_ratio": "5:4"}, prompt="x")
        self.assertTrue(detail)
        self.assertIn("画面比例", detail, f"报错没指明参数：{detail}")
        self.assertIn("16:9", detail, f"报错没列出可选值：{detail}")


class ErrorPathTests(unittest.TestCase):
    """D01–D13：每条错误都要「拦得住 + 说得清」。"""

    def test_d01_unknown_model(self):
        from app import gen_api
        try:
            gen_api.submit({"model_id": "builtin/nope", "prompt": "x"})
        except Exception as exc:  # noqa: BLE001
            detail = str(getattr(exc, "detail", exc))
            self.assertIn("模型", detail)
            return
        self.fail("未知 model_id 却提交成功")

    def test_d02_undeclared_parameter_is_rejected(self):
        detail = B.expect_error("builtin/h3-lossless", values={"nope": 1}, prompt="x")
        self.assertIn("不支持参数", detail, f"未知参数被静默忽略：{detail}")

    def test_d03_locked_node_patch_is_rejected(self):
        """D03 与 C20 同源，但走 `_local_request` 的完整归一化链路。"""
        spec = workflow_spec.load(B.workflow_name("builtin/h3-lossless"))
        item = next((l for l in spec.get("locked") or [] if str(l["node"]) == "115"), None)
        self.assertIsNotNone(item)
        detail = B.expect_error("builtin/h3-lossless", prompt="x",
                                params={str(item["node"]): {str(item["input"]): 64}})
        self.assertIn("固定", detail)

    def test_d05_missing_required_media_names_the_slot(self):
        detail = B.expect_error("builtin/h3-lipsync",
                                refs=B.refs_for("builtin/h3-lipsync", {"images": 1}), prompt="t")
        self.assertIn("必填", detail)
        self.assertIn("驱动", detail, f"报错没说是驱动音：{detail}")

    def test_d06_bad_enum(self):
        detail = B.expect_error("builtin/qwen21-turbo-t2i", values={"aspect_ratio": "5:4"}, prompt="x")
        self.assertIn("bad_enum", detail)
        self.assertIn("画面比例", detail)

    def test_d07_out_of_range_value(self):
        detail = B.expect_error("builtin/moss-t2i", values={"width": 99999}, prompt="x")
        self.assertIn("out_of_range", detail)
        self.assertIn("宽", detail)
        self.assertIn("4096", detail, "报错没给出上限")

    def test_d10_strict_spec_rejects_undeclared_field(self):
        detail = _detail({"workflow": B.workflow_name("builtin/h3-lossless"),
                          "vars": {"prompt": "x"}, "params": {"9999": {"foo": 1}},
                          "strict_spec": True})
        self.assertIn("未在契约中声明", detail)
        self.assertIn("9999.foo", detail)

    def test_d11_unknown_workflow(self):
        detail = _detail({"workflow": "canvas/nope.json"})
        self.assertIn("工作流不存在", detail)
        self.assertIn("nope.json", detail)

    def test_d12_unknown_ref_bucket_lists_available(self):
        detail = B.expect_error("builtin/h3-lossless", refs={"nope": ["a.png"]}, prompt="x")
        self.assertIn("未知的素材桶", detail)
        self.assertIn("images", detail, "报错没列出可用的桶")

    def test_d13_unknown_slot_names_available(self):
        detail = B.expect_error("builtin/h3-lossless", prompt="x",
                                refs={"images": [{"slot": "ref_image_99", "url": "a.png"}]})
        self.assertIn("没有素材槽", detail)
        self.assertIn("ref_image_1", detail, "报错没列出可用的槽")

    def test_d09_wrong_media_type_is_rejected(self):
        """D09 往图片槽传一个非图片文件应当 400。

        2026-12-08 已修：以前 `to_comfy` 对纯文件名不做类型校验，`a.mp4` 会被原样
        写进 `LoadImage.image`，等到执行端才报「文件不存在 / 类型不符」。现在提交前
        按「契约槽的 type + 扩展名归属」拦（`workflow_spec._check_media_kinds`）。
        扩展名不认识的一律放行，所以不会挡住没有扩展名或带子目录的合法文件名。
        """
        detail = B.expect_error("builtin/upscale-esrgan", refs={"images": ["a.mp4"]})
        self.assertTrue(detail, "把 mp4 传进图片槽却提交成功")
        self.assertIn("wrong_media_type", detail)
        self.assertIn("input_image", detail, "报错没点名是哪个槽")
        self.assertIn("a.mp4", detail)
        # 反向也要拦：图片进视频槽、图片进音频槽
        self.assertTrue(B.expect_error("builtin/h3-anchor", refs={"videos": ["a.png"]},
                                       values={"context_video": "c.mp4"}, prompt="t"))
        self.assertTrue(B.expect_error("builtin/audio-voiceclone-qwen3",
                                       refs={"audios": ["a.png"]}, prompt="t"))
        # 音频槽**收**视频不算错：LoadAudio 走 av 解码，带音轨的 mp4 读得动 ——
        # 「拿上一段成片当驱动音频」就是这条路（live_all_check 的 @DRV 就是 mp4）。
        # 这条断言是为了防止以后有人按「音频槽只该收 wav」的本能把它收紧。
        self.assertEqual("", B.expect_error("builtin/audio-voiceclone-qwen3",
                                            refs={"audios": ["a.mp4"]}, prompt="t"))
        # 认不出扩展名的不拦（ComfyUI 侧文件名可能没有扩展名）
        self.assertEqual("", B.expect_error("builtin/upscale-esrgan", refs={"images": ["clip"]}))


if __name__ == "__main__":
    unittest.main(verbosity=2)
