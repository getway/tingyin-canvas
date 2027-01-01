# -*- coding: utf-8 -*-
"""B 层（通用） · 15 个内置模板的出入参不变量。

编号对应 `tests/测试样例规划.md` §2.2 / §2.5（B01–B10、B29–B31）。
逐模板的专属场景在 `test_builtin_scenes.py`。

这一层与 `scripts/wf_matrix_test.py` 的区别是**期望值的来源**：矩阵脚本用契约解析
结果生成期望（自证），这里用手写 fixture + 模板原值。所以矩阵绿了这里仍可能红 ——
那正是要发现的东西。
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
from app import workflow_spec, workflows  # noqa: E402

FRAME_GRID = 17  # H3 的帧数网格：length ≡ 5 (mod 17)


def _spec_entries(app_id: str) -> dict:
    return workflow_spec.load(B.workflow_name(app_id)).get("entries") or {}


def _contract_landings(app_id: str) -> set:
    return {(str(e["node"]), str(e["input"])) for e in _spec_entries(app_id).values()}


class MediaRoutingTests(unittest.TestCase):
    """B01–B04：素材进了图没有、落在哪、有没有残留。"""

    def test_b01_n_files_in_n_files_out(self):
        """B01 传 N 个素材，图里恰好出现 N 个不同文件名（不多不少）。"""
        for app_id in B.app_ids():
            with self.subTest(app=app_id):
                refs, values = B.full_case(app_id)
                workflow, _, _ = B.submit(app_id, refs=refs, values=values, prompt="t")
                given = B.given_files(refs, values)
                actual = set(B.media_files(workflow).values())
                self.assertEqual(given, actual,
                                 f"{app_id} 给了 {len(given)} 个、图里 {len(actual)} 个；"
                                 f"多出 {sorted(actual - given)}，丢了 {sorted(given - actual)}")

    def test_b02_ith_file_lands_in_ith_slot(self):
        """B02 第 i 个文件落在第 i 个槽（逐槽比对，不接受「集合相等」）。

        集合相等只证明「没丢」，证明不了「没错位」。历史 bug 里有整整一类是
        「多图只送第一张」「数组按连线顺序而非契约顺序」，那些 bug 集合是相等的。
        """
        for app_id in B.app_ids():
            if not B.slots_of(app_id):
                continue
            with self.subTest(app=app_id):
                refs, values = B.full_case(app_id)
                workflow, _, _ = B.submit(app_id, refs=refs, values=values, prompt="t")
                want = B.expected_files(app_id, refs)
                got = B.slot_files(workflow, app_id)
                for name, filename in want.items():
                    self.assertEqual(filename, got.get(name),
                                     f"{app_id} 的 {name} 应落 {filename}，实际 {got.get(name)!r}")

    def test_b03_unprovided_slots_keep_no_sample(self):
        """B03 只给一部分素材时，其余槽不留模板样图。

        模板里每个槽都预置了作者示例文件名（`example_ref_image_1.png` 等）。没被
        用户素材覆盖的槽如果还留着它们，成片会把作者的样图当参考 —— 静默错结果。
        """
        for app_id in B.app_ids():
            slots = B.slots_of(app_id)
            if not slots:
                continue
            with self.subTest(app=app_id):
                plan = {}
                for name, slot in slots.items():
                    if name in B.dedicated_of(app_id):
                        continue
                    plan.setdefault(B.BUCKET_OF[slot["kind"]], 0)
                    plan[B.BUCKET_OF[slot["kind"]]] += 1
                # 每个桶只给 1 个，其余槽留空；专用桶也要给（否则是「缺必填」而不是「残留样图」）
                refs = {bucket: files[:1] for bucket, files in B.refs_for(app_id, plan).items()}
                values = {}
                if B.dedicated_of(app_id):
                    refs["context"] = "t_context_1.mp4"
                if "context_video" in B.params_of(app_id):
                    values["context_video"] = "t_context_1.mp4"
                workflow, _, _ = B.submit(app_id, refs=refs, values=values, prompt="t")
                keep = B.given_files(refs, values)
                samples = [name for name in B.media_files(workflow).values() if name not in keep]
                self.assertEqual([], samples, f"{app_id} 残留了未提供的槽：{samples}")

    def test_b04_media_values_are_scalar_strings(self):
        """B04 素材落点必须是裸文件名，不能是 `{slot,url}` 或 `[节点,槽]`。"""
        for app_id in B.app_ids():
            with self.subTest(app=app_id):
                refs, values = B.full_case(app_id)
                workflow, _, _ = B.submit(app_id, refs=refs, values=values, prompt="t")
                for where, name in B.media_files(workflow).items():
                    self.assertIsInstance(name, str, f"{app_id} 的 {where} 不是字符串")
                    self.assertNotIn("{", name, f"{app_id} 的 {where} 把 refs 结构写进了文件名")
                    self.assertFalse(name.startswith("["), f"{app_id} 的 {where} 写进了连线")


class GraphIntegrityTests(unittest.TestCase):
    """B05–B07：组装后的图还是不是一个能跑的图。"""

    def test_b05_no_dangling_links(self):
        """B05 每个 `[节点, 槽]` 都要指向图里真实存在的节点。"""
        for app_id in B.app_ids():
            with self.subTest(app=app_id):
                refs, values = B.full_case(app_id)
                workflow, _, _ = B.submit(app_id, refs=refs, values=values, prompt="t")
                dangling = []
                for node_id, body in workflow.items():
                    if not isinstance(body, dict):
                        continue
                    for field, value in (body.get("inputs") or {}).items():
                        if isinstance(value, list) and value and str(value[0]) not in workflow:
                            dangling.append(f"{node_id}.{field} -> {value[0]}")
                self.assertEqual([], dangling, f"{app_id} 有悬空连线：{dangling}")

    def test_b06_contract_does_not_null_out_undeclared_inputs(self):
        """B06 契约没声明的输入不能被组装过程改成 null。

        素材槽的「未提供 → 摘成 null」是预期行为（B03 要求）。但契约之外的输入
        （采样器参数、模型路径）被悄悄置 null，等于把模板改坏了还不报错。

        判据排除两类节点：① 契约落点所在的节点（`c_audio_lock=off` 时整颗音频
        锁定节点会被摘掉，这是设计）；② 素材加载器（未提供就该摘）。
        """
        from app import node_meta
        for app_id in B.app_ids():
            with self.subTest(app=app_id):
                template = B.template_of(app_id)
                landings = _contract_landings(app_id)
                owned = {node for node, _ in landings}
                refs, values = B.full_case(app_id)
                workflow, _, _ = B.submit(app_id, refs=refs, values=values, prompt="t")
                broken = []
                for node_id, body in template.items():
                    if not isinstance(body, dict) or node_id in owned:
                        continue
                    if node_meta.is_loader(str(body.get("class_type") or "")):
                        continue
                    for field, before in (body.get("inputs") or {}).items():
                        if before is None or (node_id, field) in landings:
                            continue
                        after = ((workflow.get(node_id) or {}).get("inputs") or {}).get(field, "<GONE>")
                        if after is None or after == "<GONE>":
                            broken.append(f"{node_id}.{field} 原值 {before!r} -> {after!r}")
                self.assertEqual([], broken, f"{app_id} 有非契约输入被清空：{broken}")

    def test_b07_locked_values_survive_build(self):
        """B07 组装不许改 `locked` 的值（模型占位符除外，它要按端点映射）。"""
        import re
        placeholder = re.compile(r"^(?:model-|h3-)[\w.-]+\.safetensors$", re.I)
        for app_id in B.app_ids():
            with self.subTest(app=app_id):
                template = B.template_of(app_id)
                refs, values = B.full_case(app_id)
                workflow, _, _ = B.submit(app_id, refs=refs, values=values, prompt="t")
                changed = []
                for item in workflow_spec.load(B.workflow_name(app_id)).get("locked") or []:
                    node_id, field = str(item["node"]), str(item["input"])
                    before = ((template.get(node_id) or {}).get("inputs") or {}).get(field, "<GONE>")
                    if before == "<GONE>" or placeholder.match(str(before or "")):
                        continue
                    after = ((workflow.get(node_id) or {}).get("inputs") or {}).get(field, "<GONE>")
                    if after != before:
                        changed.append(f"{node_id}.{field}: {before!r} -> {after!r}")
                self.assertEqual([], changed, f"{app_id} 的 locked 值被改：{changed}")


class ParamSemanticsTests(unittest.TestCase):
    """B09–B10：提示词与单位换算。"""

    def test_b09_picture_placeholders_follow_the_template(self):
        """B09 提示词占位符：Qwen 系不许残留 `<Picture N>`，H3 系必须原样保留。"""
        for app_id in B.app_ids():
            if not B.has_prompt(app_id) or "qwen" not in app_id:
                continue
            shots = [n for n, s in B.slots_of(app_id).items()
                     if s["kind"] == "image" and n not in B.dedicated_of(app_id)]
            if not shots:
                continue  # 纯文生图模板没有图槽，不适用
            with self.subTest(app=app_id):
                workflow, _, _ = B.submit(app_id, refs=B.refs_for(app_id, {"images": len(shots)}),
                                          prompt="把背景换成海边 <Picture 1>")
                text = str(B.param_value(workflow, app_id, "prompt") or "")
                self.assertNotIn("<Picture", text, f"{app_id} 把 H3 的占位符原样留给了 Qwen")
        for app_id in ("builtin/h3-lossless", "builtin/h3-full-single"):
            with self.subTest(app=app_id):
                workflow, _, _ = B.submit(app_id, refs=B.refs_for(app_id, {"images": 2}),
                                          prompt="参考 <Picture 1> 和 <Picture 2>")
                text = str(B.param_value(workflow, app_id, "prompt") or "")
                self.assertIn("<Picture 1>", text)
                self.assertIn("<Picture 2>", text)

    def test_b10_duration_lands_on_the_frame_grid(self):
        """B10 `duration_seconds` 换算出的帧数必须落在 `17k+5` 网格上。

        不比对某个节点的具体数字（那是模板实现细节），而是验数学不变量：
        帧数 ≡ 5 (mod 17)，且与「秒数 × 帧率」相差不到半个网格。
        """
        app_id = "builtin/h3-lossless"
        fps = 24
        for seconds in (5, 8, 10):
            with self.subTest(seconds=seconds):
                workflow, _, _ = B.submit(app_id, refs=B.refs_for(app_id, {"images": 1}),
                                          values={"duration_seconds": seconds}, prompt="t")
                frames = _frames_of(workflow, seconds)
                self.assertIsNotNone(frames, "找不到帧数落点")
                self.assertEqual(5, int(frames) % FRAME_GRID,
                                 f"{seconds}s 算出 {frames} 帧，不在 17k+5 网格上")
                self.assertLess(abs(int(frames) - seconds * fps), FRAME_GRID / 2,
                                f"{seconds}s 算出 {frames} 帧，与 24fps 的 {seconds * fps} 差太多")

    def test_b10b_big_seed_is_not_truncated(self):
        """B10b 超大种子按落点节点声明上限 clamp（防 ComfyUI 拒单），不溢出不负数。"""
        big = 9007199254740991
        workflow, _, _ = B.submit("builtin/moss-t2i", values={"seed": big}, prompt="t")
        seed = B.param_value(workflow, "builtin/moss-t2i", "seed")
        self.assertGreater(seed, 0)
        self.assertLessEqual(seed, big)


def _frames_of(workflow: dict, seconds: float):
    """找 H3 的帧数落点：`length` 上游那个整数或表达式节点，按 `seconds` 求值。"""
    for body in workflow.values():
        if not isinstance(body, dict):
            continue
        length = (body.get("inputs") or {}).get("length")
        if not (isinstance(length, list) and length):
            continue
        inputs = (workflow.get(str(length[0])) or {}).get("inputs") or {}
        if isinstance(inputs.get("value"), (int, float)):
            return inputs["value"]
        expr = str(inputs.get("expression") or "")
        if expr:
            # 表达式节点（17k+5 的网格就在模板自己的 formula 里）
            try:
                return eval(expr, {"__builtins__": {"max": max, "min": min, "round": round,
                                                    "abs": abs, "int": int}}, {"a": float(seconds)})
            except Exception:  # noqa: BLE001
                return None
    return None


class ZeroSourceTests(unittest.TestCase):
    """B29–B31：完全不给素材时的行为（2026-12-08 实测是 P0）。"""

    def test_b29_required_slots_reject_zero_source(self):
        """B29a 契约标了 `required` 的槽，零素材提交必须 400（这一条现在是对的）。"""
        for app_id in B.app_ids():
            required = [n for n, s in B.slots_of(app_id).items() if s.get("required")]
            if not required:
                continue
            with self.subTest(app=app_id):
                detail = B.expect_error(app_id, refs={}, prompt="t")
                self.assertTrue(detail, f"{app_id} 缺必填素材 {required} 却提交成功")

    def test_b29b_needs_source_apps_reject_zero_source(self):
        """B29b 目录声明「必须带底图」的模板，零素材也必须 400。

        曾经的缺陷（规划 §2.5，2026-12-08 已修）：这 7 条模板的槽在契约里都没标
        `required`（`needs_source` 只活在目录侧），零素材提交一路走到组装、跑起
        模板作者自己的样图。修法是让契约与目录对齐 —— 目录说「必须带底图」，
        该落点就得是必填槽（A09 守这条对齐）。
        """
        from app import resource_spec
        missing = []
        checked = 0
        for app_id in B.app_ids():
            row, _ = resource_spec.lookup_tool(B.workflow_name(app_id))
            if not row or not resource_spec.needs_source(row):
                continue
            checked += 1
            if not B.expect_error(app_id, refs={}, prompt="t"):
                missing.append(app_id)
        self.assertGreaterEqual(checked, 6, "目录里没识别出「必须带底图」的模板")
        self.assertEqual([], missing, f"这些模板零素材提交成功了：{missing}")

    def test_b30_zero_source_leaves_no_sample_files(self):
        """B30 零素材提交时，图里不该出现模板作者的示例素材。

        与 B29b 同一根因（2026-12-08 已修，两处一起改）：`prune_unprovided` 的进门
        条件是「至少给了一个 ref_ 槽」，零素材时整个函数不跑，样图原样留在图里。
        现在「必须带底图」的模板在契约层就是必填，零素材先被 400 拦下；剩下那些
        「零素材合法」的模板本来就没有示例素材。这条不看接口返回值，只看图里
        实际有什么 —— 所以即使将来把 B29b 改成「不报错但摘干净」，它仍然有效。
        """
        leftovers = []
        for app_id in B.app_ids():
            try:
                workflow, _, _ = B.submit(app_id, refs={}, prompt="t")
            except Exception:  # noqa: BLE001 - 被拦下就是正确行为
                continue
            samples = [n for n in B.media_files(workflow).values()
                       if "example" in n or n.endswith(("_input.png", "voice_ref.mp3"))]
            if samples:
                leftovers.append(f"{app_id}: {samples}")
        self.assertEqual([], leftovers, "零素材提交跑起了模板样图：\n" + "\n".join(leftovers))


if __name__ == "__main__":
    unittest.main(verbosity=2)
