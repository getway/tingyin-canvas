# -*- coding: utf-8 -*-
"""B 层（逐模板） · 15 个内置模板的专属场景。

编号对应 `tests/测试样例规划.md` §2.3 / §2.4（B11–B28、B31）。
通用不变量在 `test_builtin_slots.py`，这里只放「那个模板才会踩到」的组合。
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
for extra in (ROOT, ROOT / "tests"):
    if str(extra) not in sys.path:
        sys.path.insert(0, str(extra))

import builtin_io as B  # noqa: E402


class H3SlotScenes(unittest.TestCase):
    """H3 六条：槽多、有专用桶、有必填，错位和抢占都发生在这里。"""

    def test_b12_text_only_video_needs_no_media(self):
        """B12 无必填槽的 H3 模板允许零素材（纯文生视频）。

        `h3-anchor` 不在其中：它的接续源是必填参数，零素材本来就该被拒（B35 测另一面）。
        """
        for app_id in ("builtin/h3-lossless", "builtin/h3-full-single"):
            with self.subTest(app=app_id):
                detail = B.expect_error(app_id, refs={}, prompt="t")
                self.assertEqual("", detail, f"{app_id} 零素材被拒：{detail}")

    def test_b13_context_video_does_not_shift_ref_videos(self):
        """B13 接续源不许占用参考视频的编号（历史 bug C10）。

        画布会同时递 `context`（接续源）和 `videos`（参考视频）。接续源走专用落点
        `900.file`，参考视频仍从 `ref_video_1` 开始 —— 一旦两者混进同一个编号池，
        用户给的视频会整体错一格，接续源反而变成了参考视频。
        """
        app_id = "builtin/h3-anchor"
        refs = {"videos": ["u_ref_1.mp4"], "context": "u_context.mp4"}
        workflow, _, _ = B.submit(app_id, refs=refs, prompt="t")
        self.assertEqual("u_context.mp4", B.param_value(workflow, app_id, "context_video"))
        files = B.slot_files(workflow, app_id)
        self.assertEqual("u_ref_1.mp4", files.get("ref_video_1"), "参考视频被接续源挤位")
        for later in ("ref_video_2", "ref_video_3"):
            self.assertNotIn(later, files, f"{later} 不该有值")

    def test_b14_lipsync_without_drive_audio_is_rejected(self):
        """B14 缺驱动音必须明确报错，不能组装出无声视频。"""
        detail = B.expect_error("builtin/h3-lipsync",
                                refs=B.refs_for("builtin/h3-lipsync", {"images": 1}), prompt="t")
        self.assertTrue(detail, "缺 drive_audio 却提交成功")
        self.assertIn("必填", detail)

    def test_b15_audio_lock_keeps_the_drive_track(self):
        """B15 `c_audio_lock=lock` 时锁定节点在位，且音轨来自驱动音。"""
        app_id = "builtin/h3-lipsync"
        refs = B.refs_for(app_id, {"images": 1, "audios": 1})
        locked, _, _ = B.submit(app_id, refs=refs, values={"c_audio_lock": "lock"}, prompt="t")
        self.assertIn("9001", locked, "lock 模式下音轨锁定节点被摘掉了")
        self.assertEqual("t_audio_1.wav", B.media_files(locked).get("9060.audio"))
        off, _, _ = B.submit(app_id, refs=refs, values={"c_audio_lock": "off"}, prompt="t")
        self.assertNotIn("9001", off, "off 模式下锁定节点应当在，说明开关没生效")

    def test_b16_lipsync_anchor_requires_both_inputs(self):
        """B16 接续 + 口播模板的两个必填位各自独立：只给一个必须报错。"""
        app_id = "builtin/h3-lipsync-anchor"
        only_context = B.expect_error(app_id, refs={"context": "u_ctx.mp4"}, prompt="t")
        self.assertTrue(only_context, "只给接续源却提交成功（缺驱动音）")
        only_audio = B.expect_error(app_id, refs=B.refs_for(app_id, {"audios": 1}), prompt="t")
        self.assertTrue(only_audio, "只给驱动音却提交成功（缺接续源）")
        refs = B.refs_for(app_id, {"images": 1, "audios": 1})
        refs["context"] = "u_ctx.mp4"
        workflow, _, _ = B.submit(app_id, refs=refs, prompt="t")
        files = B.slot_files(workflow, app_id)
        self.assertEqual("u_ctx.mp4", files.get("context_video"))
        self.assertEqual("t_audio_1.wav", files.get("drive_audio"))

    def test_b17_continuum_accepts_its_own_template_value(self):
        """B17 模板遗留值（`Auto from First Image`）放行，非法值仍然拒绝（C11）。"""
        app_id = "builtin/h3-continuum"
        refs = B.refs_for(app_id, {"images": 1, "audios": 1})
        workflow, request, _ = B.submit(app_id, refs=refs,
                                       values={"aspect_ratio": "Auto from First Image"}, prompt="t")
        self.assertEqual("Auto from First Image", B.param_value(workflow, app_id, "aspect_ratio"))
        self.assertTrue((request.get("vars") or {}).get("aspect_ratio") is not None)
        detail = B.expect_error(app_id, refs=refs, values={"aspect_ratio": "5:4"}, prompt="t")
        self.assertIn("画面比例", detail)

    def test_b18_continuum_required_slots_are_independent(self):
        """B18 整曲接续的两张必填（驱动音 + 首图）缺一不可。"""
        app_id = "builtin/h3-continuum"
        self.assertTrue(B.expect_error(app_id, refs=B.refs_for(app_id, {"images": 1}), prompt="t"),
                        "只给图却提交成功（缺驱动音）")
        self.assertTrue(B.expect_error(app_id, refs=B.refs_for(app_id, {"audios": 1}), prompt="t"),
                        "只给音频却提交成功（缺首图）")

    def test_b19_full_single_takes_five_images(self):
        """B19 五图模板：传 5 个就落 5 个，第 5 个不许被上限吃掉。"""
        app_id = "builtin/h3-full-single"
        refs = B.refs_for(app_id, {"images": 5})
        workflow, _, _ = B.submit(app_id, refs=refs, prompt="t")
        want = B.expected_files(app_id, refs)
        got = B.slot_files(workflow, app_id)
        self.assertEqual(5, len(want))
        self.assertEqual(want, {k: got.get(k) for k in want})


class ImageToolScenes(unittest.TestCase):
    """生图 / 编辑 / 修复 / 超分 / 语音：参数落点与多图归位。"""

    def test_b20_t2i_resolution_parameters_land_together(self):
        """B20 画幅与像素数必须落在同一个分辨率节点上（同一节点才有意义）。

        像素是不是 32 的倍数由 `ResolutionSelector` 运行时算，静态图里看不到 ——
        这一层只验「两个参数落到同一处且值正确」，实际像素尺寸归真机（E02）。
        """
        app_id = "builtin/qwen21-turbo-t2i"
        workflow, _, _ = B.submit(app_id, values={"aspect_ratio": "16:9", "megapixels": 0.7}, prompt="t")
        self.assertEqual("16:9 (Widescreen)", B.param_value(workflow, app_id, "aspect_ratio"))
        self.assertEqual(0.7, B.param_value(workflow, app_id, "megapixels"))
        node = str(B.params_of(app_id)["aspect_ratio"]["node"])
        same = str(B.params_of(app_id)["megapixels"]["node"])
        self.assertEqual(node, same, "画幅与像素数落到不同节点，尺寸会各算各的")

    def test_b21_moss_takes_width_height_and_big_seed(self):
        """B21 宽高按值落点；超大种子按落点节点声明上限 clamp 防拒单。"""
        app_id = "builtin/moss-t2i"
        workflow, _, _ = B.submit(app_id, values={"width": 1024, "height": 768,
                                                 "seed": 9007199254740991}, prompt="t")
        self.assertEqual(1024, B.param_value(workflow, app_id, "width"))
        self.assertEqual(768, B.param_value(workflow, app_id, "height"))
        seed = B.param_value(workflow, app_id, "seed")
        self.assertGreater(seed, 0)
        self.assertLessEqual(seed, 9007199254740991)

    def test_b22_edit_places_images_by_slot_name_not_arrival_order(self):
        """B22 带槽名的多图按名字归位，不按到达顺序（C13 / C16）。"""
        app_id = "builtin/qwen21-turbo-edit"
        refs = {"images": [{"slot": "ref_image_3", "url": "third.png"},
                           {"slot": "input_image", "url": "base.png"}]}
        workflow, _, _ = B.submit(app_id, refs=refs, prompt="t")
        files = B.slot_files(workflow, app_id)
        self.assertEqual("base.png", files.get("input_image"))
        self.assertEqual("third.png", files.get("ref_image_3"))
        self.assertNotIn("ref_image_2", files)

    def test_b23_inpaint_takes_two_images(self):
        """B23 局部重绘：底图与蒙版图各自落位。"""
        app_id = "builtin/qwen21-turbo-inpaint"
        refs = B.refs_for(app_id, {"images": 2})
        workflow, _, _ = B.submit(app_id, refs=refs, prompt="t")
        self.assertEqual(B.expected_files(app_id, refs),
                         {k: v for k, v in B.slot_files(workflow, app_id).items() if k in ("input_image", "ref_image_2")})

    def test_b24_remove_takes_one_image(self):
        """B24 去水印：只传 1 张时第二槽不许有残留。"""
        app_id = "builtin/qwen21-turbo-remove"
        workflow, _, _ = B.submit(app_id, refs=B.refs_for(app_id, {"images": 1}), prompt="t")
        self.assertEqual({"input_image": "t_image_1.png"}, B.slot_files(workflow, app_id))

    def test_b25_outpaint_padding_does_not_cross_wires(self):
        """B25 四方向填充各落各的输入，四个值互不串位。"""
        app_id = "builtin/qwen21-turbo-outpaint"
        values = {"c_pad_left": 11, "c_pad_right": 22, "c_pad_top": 33, "c_pad_bottom": 44}
        workflow, _, _ = B.submit(app_id, refs=B.refs_for(app_id, {"images": 1}),
                                  values=values, prompt="t")
        for name, want in values.items():
            self.assertEqual(want, B.param_value(workflow, app_id, name), f"{name} 串位了")

    def test_b26_upscale_esrgan_needs_no_prompt(self):
        """B26 超分没有参数也不收提示词：不许被当成生成工具。"""
        app_id = "builtin/upscale-esrgan"
        self.assertFalse(B.has_prompt(app_id), "超分模板不该有提示词变量")
        workflow, _, meta = B.submit(app_id, refs=B.refs_for(app_id, {"images": 1}))
        self.assertEqual({"input_image": "t_image_1.png"}, B.slot_files(workflow, app_id))
        self.assertEqual("", str(getattr(meta, "get", lambda *_: "")("prompt") or ""))

    def test_b27_upscale_vosr2_long_side_lands_once(self):
        """B27 长边参数只落在它自己的输入上。"""
        app_id = "builtin/upscale-vosr2-seedvr2"
        workflow, _, _ = B.submit(app_id, refs=B.refs_for(app_id, {"images": 1}),
                                  values={"c_long_side": 2048})
        self.assertEqual(2048, B.param_value(workflow, app_id, "c_long_side"))

    def test_b37_upscale_kandinsky_factor_and_creativity_land_separately(self):
        """B37 图像超分：放大倍数与创意强度各落各的输入，互不串位；也不要提示词。

        这条模板的节点自带 VAE 与权重，没有提示词变量 —— 硬塞提示词会被拒。
        口径与 B26 的 ESRGAN 一致：超分是「工具」，不是「生成模型」。
        """
        app_id = "builtin/upscale-kandinsky-sr2"
        self.assertFalse(B.has_prompt(app_id), "超分模板不该有提示词变量")
        workflow, _, _ = B.submit(app_id, refs=B.refs_for(app_id, {"images": 1}),
                                  values={"c_upscale_factor": "x2", "c_creativity": 6})
        self.assertEqual("x2", B.param_value(workflow, app_id, "c_upscale_factor"))
        self.assertEqual(6, B.param_value(workflow, app_id, "c_creativity"))
        self.assertEqual({"input_image": "t_image_1.png"}, B.slot_files(workflow, app_id))

    def test_b28_voiceclone_takes_reference_audio(self):
        """B28 音色克隆：参考音进槽，不因「没有视频」误判缺素材。"""
        app_id = "builtin/audio-voiceclone-qwen3"
        workflow, _, _ = B.submit(app_id, refs=B.refs_for(app_id, {"audios": 1}), prompt="t")
        self.assertEqual({"source_audio": "t_audio_1.wav"}, B.slot_files(workflow, app_id))


class BoundaryScenes(unittest.TestCase):
    """§2.4 的边界：越界、重复、空值、专用桶单独给、参数缺省。"""

    def test_b31_one_image_leaves_other_edit_slots_empty(self):
        """B31 编辑模板有 3 个样图槽，只传 1 张时另 2 个槽必须摘干净。"""
        app_id = "builtin/qwen21-turbo-edit"
        workflow, _, _ = B.submit(app_id, refs=B.refs_for(app_id, {"images": 1}), prompt="t")
        self.assertEqual({"input_image": "t_image_1.png"}, B.slot_files(workflow, app_id))

    def test_b32_overflow_is_rejected_not_silently_dropped(self):
        """越界：超过槽数的素材必须报错，不能悄悄少收。"""
        app_id = "builtin/qwen21-turbo-remove"  # 只有 1 个图槽
        detail = B.expect_error(app_id, refs=B.refs_for(app_id, {"images": 2}), prompt="t")
        self.assertTrue(detail, "传了 2 张给只有 1 个槽的模板却提交成功")
        self.assertIn("最多", detail)

    def test_b33_same_file_in_two_slots_is_kept_twice(self):
        """同一个文件名给两个槽：两个槽都写它，不许去重成一个。"""
        app_id = "builtin/h3-lossless"
        refs = {"images": ["same.png"]}
        workflow, _, _ = B.submit(app_id, refs=refs, prompt="t")
        files = B.slot_files(workflow, app_id)
        self.assertEqual("same.png", files.get("ref_image_1"))
        self.assertNotIn("ref_image_2", files, "只给 1 个不该占两个槽")
        both = {"images": [{"slot": "ref_image_1", "url": "same.png"},
                           {"slot": "ref_image_2", "url": "same.png"}]}
        workflow, _, _ = B.submit(app_id, refs=both, prompt="t")
        files = B.slot_files(workflow, app_id)
        self.assertEqual(("same.png", "same.png"), (files.get("ref_image_1"), files.get("ref_image_2")))

    def test_b34_empty_filename_is_rejected_explicitly(self):
        """B34 空文件名必须被明确拒绝，不能把 `"None"` / `""` 写进加载器。

        实测现状是「400 参考素材为空」（`RefError` → 路由层转 400），比「当作未提供
        继续跑」更明确 —— 前端表单空值提交时，用户要知道是自己少填了东西。
        """
        app_id = "builtin/h3-lossless"
        detail = B.expect_error(app_id, refs={"images": [""]}, prompt="t")
        self.assertTrue(detail, "空文件名却提交成功")
        self.assertTrue("素材" in detail or "为空" in detail, f"报错没说清是素材为空：{detail}")

    def test_b35_context_alone_does_not_report_missing_media(self):
        """专用桶单独给：只给接续源时不该报「缺参考视频」。"""
        app_id = "builtin/h3-anchor"
        workflow, _, _ = B.submit(app_id, refs={"context": "u_ctx.mp4"}, prompt="t")
        self.assertEqual("u_ctx.mp4", B.param_value(workflow, app_id, "context_video"))

    def test_b36_default_params_keep_template_values(self):
        """参数缺省：不传 vars 时参数部分沿用模板值（素材另按 B29 判）。"""
        app_id = "builtin/moss-t2i"
        workflow, _, _ = B.submit(app_id, prompt="t")
        template = B.template_of(app_id)
        for name in ("width", "height"):
            item = B.params_of(app_id)[name]
            before = ((template.get(item["node"]) or {}).get("inputs") or {}).get(item["input"])
            if before is None:
                continue
            self.assertEqual(before, B.param_value(workflow, app_id, name), f"{name} 没沿用模板值")


if __name__ == "__main__":
    unittest.main(verbosity=2)
