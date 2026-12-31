# -*- coding: utf-8 -*-
"""A 层 · 15 份内置契约的静态一致性（离线、不联网、不占 GPU）。

真值来源：模板 JSON 原值 + `/object_info` 类声明 + 目录清单原文。
被测对象：`.config.json` 里的 `standard` / `custom` / `locked` 三段。

这一层的价值是「在动手提交之前就知道契约和模板是否已经漂移」。B 层查的是
「提交后落点对不对」，两者不能互相替代：模板改了但契约没改时，B 层可能因为
契约和模板一起错而照样绿。

编号对应 `tests/测试样例规划.md` §1（A01–A08）。
运行：`python tests/test_builtin_contracts.py`
"""
from __future__ import annotations

import json
import re
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
for extra in (ROOT, ROOT / "tests", ROOT / "scripts"):
    if str(extra) not in sys.path:
        sys.path.insert(0, str(extra))

import builtin_io as B  # noqa: E402
from app import comfy, gen_catalog, node_meta, workflow_spec, workflows  # noqa: E402

# 模型权重文件名在开源发布前被替换成占位符（`scripts/placeholderize_workflows.py`），
# 运行期再按 `.env` 的 SIMPLE_MODEL_MAP 还原。占位符的编号随仓库文件变动，
# 不能当稳定真值，所以这类 locked 只校验落点与类型，不校验字面值。
PLACEHOLDER_RX = re.compile(
    r"^(?:model-|h3-)[\w.-]+\.(?:safetensors|ckpt|pt|pth|bin|gguf|onnx)$", re.I)


def _object_info() -> dict:
    try:
        return comfy.object_info() or {}
    except Exception:  # noqa: BLE001 - ComfyUI 离线时 object_info 不可用
        return {}


def _is_output_node(class_type: str) -> bool:
    """是不是「写盘节点」——问机器声明的 `output_node`，不靠类名。

    `VHS_VideoCombine` 类名里既没有 save 也没有 preview，靠正则猜会漏掉 h3 全系
    的成片节点（这张表以前就漏过一次：只认 `Save*`，h3 的成片被当成悬空）。
    """
    return bool((_object_info().get(class_type) or {}).get("output_node"))


def _config(app_id: str) -> dict:
    path = ROOT / "workflows" / B.workflow_name(app_id)
    return json.loads(Path(str(path).replace(".json", ".config.json")).read_text(encoding="utf-8"))


def _class_entry(class_type: str) -> dict:
    return _object_info().get(class_type) or {}


def _declared_inputs(class_type: str) -> dict:
    """该类声明过的全部输入名（required + optional）。"""
    entry = _class_entry(class_type)
    out: dict = {}
    for section in ("required", "optional"):
        out.update((entry.get("input") or {}).get(section) or {})
    return out


def _autogrow_ok(class_type: str, field: str) -> bool:
    """`ref_images.ref_image_8` 这种展开写法是否在该类的 autogrow 声明范围内。"""
    group, _, leaf = field.partition(".")
    if not group or not leaf:
        return False
    groups = node_meta.autogrow_groups(class_type)
    if group not in groups:
        return False
    cap = int(node_meta.autogrow_caps(class_type).get(group) or 0)
    prefix = str(node_meta.autogrow_prefix(class_type, group) or "")
    if not prefix or not leaf.startswith(prefix):
        return False
    tail = leaf[len(prefix):]
    return tail.isdigit() and (cap <= 0 or int(tail) < cap)


def _downstream(workflow: dict) -> dict:
    """`{上游节点: [下游节点...]}`：一次建好，A05 反复用。"""
    edges: dict[str, list[str]] = {}
    for node_id, body in workflow.items():
        if not isinstance(body, dict):
            continue
        for value in (body.get("inputs") or {}).values():
            if isinstance(value, list) and value and str(value[0]) in workflow:
                edges.setdefault(str(value[0]), []).append(str(node_id))
    return edges


class StaticContractTests(unittest.TestCase):
    """A01–A08：契约与模板、目录、机器声明之间不许漂移。"""

    def test_a01_every_app_has_workflow_and_contract(self):
        """A01 目录里的每一条都要有工作流文件 + 同名 `.config.json`。"""
        for app in B.BUILTIN:
            with self.subTest(app=app["id"]):
                wf_path = ROOT / "workflows" / str(app["workflow"])
                cfg_path = Path(str(wf_path).replace(".json", ".config.json"))
                self.assertTrue(wf_path.exists(), f"缺工作流文件：{wf_path}")
                self.assertTrue(cfg_path.exists(), f"缺契约文件：{cfg_path}")
                if app.get("ship") is False:
                    continue  # 不随包分发（如 Pika 双采需自备映射），不进 fixture 真值表
                self.assertIn(str(app["id"]), B.APPS, "契约存在但没进 fixture 真值表")

    def test_a02_every_entry_lands_on_a_real_target(self):
        """A02 契约里每个落点都要能在模板或类声明里找到接收者。

        三级判据（按「机器能证明」的强度排）：
          1. 模板里该节点已经有这个输入键 —— 最直接；
          2. 该类在 `/object_info` 里声明了这个输入（optional 常见：模板没接线但合法）；
          3. autogrow 组的合法展开（`ref_images.ref_image_8` 这种模板只声明组名）。
        三级都不成立，说明契约在往一个不存在的输入写值 —— 提交时会静默丢素材。
        """
        if not _object_info():
            self.skipTest("ComfyUI 离线，object_info 不可用（环境缺失）")
        for app_id in B.app_ids():
            workflow = B.template_of(app_id)
            spec = workflow_spec.load(B.workflow_name(app_id))
            for name, entry in (spec.get("entries") or {}).items():
                with self.subTest(app=app_id, var=name):
                    node_id, field = str(entry["node"]), str(entry["input"])
                    body = workflow.get(node_id)
                    self.assertIsNotNone(body, f"{name} 落在不存在的节点 {node_id}")
                    class_type = str(body.get("class_type") or "")
                    landed = field in (body.get("inputs") or {})
                    declared = field in _declared_inputs(class_type)
                    grown = _autogrow_ok(class_type, field)
                    self.assertTrue(
                        landed or declared or grown,
                        f"{name} 落在 {node_id}({class_type}).{field}，"
                        f"但模板没接线、类没声明、也不是 autogrow 展开")

    def test_a03_locked_targets_exist_and_values_match_template(self):
        """A03 `locked` 要么值与模板原值完全相同，要么是指向模型的占位符。

        非占位符的值必须逐字等于模板原值：这是「契约说这个值固定」的唯一证据。
        一旦模板里改了这个值而 locked 没跟着改，用户在界面上看到的是 A、
        实际跑的是 B —— 而且不报错。
        """
        failures: list[str] = []
        checked = 0
        for app_id in B.app_ids():
            workflow = B.template_of(app_id)
            spec = workflow_spec.load(B.workflow_name(app_id))
            for item in spec.get("locked") or []:
                node_id, field = str(item["node"]), str(item["input"])
                value = item.get("value")
                body = workflow.get(node_id)
                if body is None:
                    failures.append(f"{app_id}: locked 指向不存在的节点 {node_id}.{field}")
                    continue
                inputs = body.get("inputs") or {}
                if field not in inputs:
                    failures.append(f"{app_id}: locked 指向不存在的输入 {node_id}.{field}")
                    continue
                checked += 1
                if PLACEHOLDER_RX.match(str(value or "")):
                    self.assertIsInstance(inputs[field], str,
                                          f"{app_id}: {node_id}.{field} 是模型占位符但模板值不是字符串")
                    continue
                if value != inputs[field]:
                    failures.append(
                        f"{app_id}: {node_id}.{field} 契约锁 {value!r} 而模板是 {inputs[field]!r}")
        self.assertGreater(checked, 300, "locked 项数量异常，可能契约没读全")
        self.assertEqual([], failures, "locked 与模板已漂移：\n" + "\n".join(failures))

    def test_a04_autogrow_slots_stay_within_declared_caps(self):
        """A04 autogrow 槽数不许超过机器声明的上限，且上限不是写死的。

        槽位上限的唯一来源是节点声明里的 `max`（本机 H3 = 9/3/3）。历史上这张表
        只认 `MiniMaxH3ReferenceToVideo` 一个类，换成 `MiniMaxH3UnifiedToVideo`
        就少一半槽位（ref_image_4..9 全丢），所以这里顺带验证「换个类也算得出同样的上限」。
        """
        if not _object_info():
            self.skipTest("ComfyUI 离线，object_info 不可用（环境缺失）")
        for app_id in B.app_ids():
            workflow = B.template_of(app_id)
            grown: dict[tuple, int] = {}
            for name, slot in B.slots_of(app_id).items():
                node_id, field = str(slot["node"]), str(slot["input"])
                if "." not in field:
                    continue
                class_type = str((workflow.get(node_id) or {}).get("class_type") or "")
                group = field.split(".", 1)[0]
                grown[(class_type, group)] = grown.get((class_type, group), 0) + 1
            for (class_type, group), used in grown.items():
                with self.subTest(app=app_id, group=group):
                    cap = int(node_meta.autogrow_caps(class_type).get(group) or 0)
                    self.assertGreater(cap, 0, f"{class_type}.{group} 查不到声明上限")
                    self.assertLessEqual(used, cap, f"{app_id} 给 {group} 开了 {used} 个槽，上限 {cap}")
        # 上限来自声明而非类名白名单：两个 H3 节点类算出来的上限必须一致
        caps = [node_meta.autogrow_caps(c) for c in ("MiniMaxH3UnifiedToVideo",
                                                     "MiniMaxH3ReferenceToVideo")]
        caps = [c for c in caps if c]
        self.assertGreaterEqual(len(caps), 2, "H3 节点类没被 /object_info 收录")
        self.assertEqual(caps[0], caps[1], "同类 H3 节点算出的 autogrow 上限不一致")

    def test_a05_primary_output_reaches_a_save_node(self):
        """A05 契约声明的成片节点必须真实存在，且能从它走到保存节点。"""
        if not _object_info():
            self.skipTest("ComfyUI 离线，object_info 不可用（环境缺失）")
        for app_id in B.app_ids():
            with self.subTest(app=app_id):
                primary = B.primary_of(app_id)
                self.assertTrue(primary, "契约没声明 primary 输出")
                node_id = str(primary.get("node"))
                workflow = B.template_of(app_id)
                self.assertIn(node_id, workflow, f"成片节点 {node_id} 不在模板里")
                self.assertIn(str(primary.get("kind") or ""), ("image", "video", "audio"))
                edges = _downstream(workflow)
                seen, queue, found = {node_id}, [node_id], []
                while queue:
                    current = queue.pop()
                    body = workflow.get(current) or {}
                    if _is_output_node(str(body.get("class_type") or "")):
                        found.append(current)
                    for nxt in edges.get(current, []):
                        if nxt not in seen:
                            seen.add(nxt)
                            queue.append(nxt)
                self.assertTrue(found, f"成片节点 {node_id} 走不到任何写盘节点（产物会丢）")

    def test_a06_declared_ref_slots_match_contract_slots(self):
        """A06 目录广告的槽数必须等于契约里的槽数（按类型）。

        门面写「最多 3 个视频」而契约只有 1 个槽时，用户传第 2 个会被静默丢弃。
        """
        for app in B.BUILTIN:
            app_id = str(app["id"])
            if app_id not in B.APPS:
                continue
            declared = ((app.get("capabilities") or {}).get("ref_slots") or {})
            if not declared:
                continue
            with self.subTest(app=app_id):
                actual: dict[str, int] = {}
                for name, slot in B.slots_of(app_id).items():
                    if name in B.dedicated_of(app_id):
                        continue
                    actual[slot["kind"]] = actual.get(slot["kind"], 0) + 1
                for kind, count in declared.items():
                    self.assertEqual(int(count), actual.get(kind, 0),
                                     f"{app_id} 广告 {kind} 槽 {count} 个，契约只有 {actual.get(kind, 0)} 个")

    def test_a07_upscale_is_not_a_generation_tool(self):
        """A07 超分类模板不能出现在「生成」菜单里（它们必须带底图）。"""
        upscale_ids = {str(a["id"]) for a in B.BUILTIN if a.get("kind") == "upscale"}
        self.assertTrue(upscale_ids, "目录里没有超分类模板，规则失效")
        presets = gen_catalog.video_presets() or {}
        listed: set[str] = set()

        def collect(node) -> None:
            if isinstance(node, dict):
                for key, value in node.items():
                    if key in ("id", "model_id") and isinstance(value, str):
                        listed.add(value)
                    collect(value)
            elif isinstance(node, list):
                for item in node:
                    collect(item)

        collect(presets)
        clash = upscale_ids & listed
        self.assertEqual(set(), clash, f"超分模板混进了生成菜单：{sorted(clash)}")

    def test_a08_no_builtin_node_ids_in_code(self):
        """A08 代码里不许再出现具体节点号兜底（132 / 129 / 136 / 900）。"""
        import hardcode_audit  # scripts/ 已在 sys.path
        hits = [h for h in hardcode_audit.scan() if h.get("kind") == "node_id_py"]
        self.assertEqual([], [(h["path"], h.get("line"), h.get("text")) for h in hits],
                         "又出现了按节点号兜底：改成按字段语义找（见 AGENTS §15.1a）")

    def test_a09_needs_source_slot_is_required(self):
        """A09 目录说「必须带底图」的模板，那个落点在契约里必须是必填槽。

        两个来源各自手写：目录的 `request.params.source` 决定画布上要不要挂图，
        契约的 `required` 决定接口层拦不拦。二者不齐时，前端会拦、接口不拦 ——
        不传素材的请求一路走到组装，最后跑起模板作者自己的样图
        （`example_input_image.png` / `voice_ref.mp3`），用户拿到一张不是自己
        素材的结果还以为是成功了。2026-12-08 实测 7 条模板同时中招。

        读的是 `.config.json` 原文（不是 `workflow_spec.load()` 的派生结果）：
        派生结果里 `required` 是解析器给的，用它验证解析器等于自证。
        """
        from app import resource_spec
        checked = 0
        misses: list[str] = []
        for app_id in B.app_ids():
            row, _ = resource_spec.lookup_tool(B.workflow_name(app_id))
            if not row or not resource_spec.needs_source(row):
                continue
            checked += 1
            item = ((row.get("request") or {}).get("params") or {}).get("source")
            at = str(item.get("at") if isinstance(item, dict) else item or "")
            node, _, field = at.partition(".")
            config = _config(app_id)
            slots = [e for layer in ("standard", "custom")
                     for e in (config.get(layer) or [])
                     if e.get("kind") == "slot"
                     and str(e.get("node")) == node and str(e.get("input")) == field]
            if not slots:
                misses.append(f"{app_id}: 目录的 source 落点 {at!r} 不在契约槽表里")
            elif not all(e.get("required") for e in slots):
                misses.append(f"{app_id}: {slots[0].get('var')}（{at}）没标 required")
        self.assertGreaterEqual(checked, 6, "目录里没识别出「必须带底图」的模板")
        self.assertEqual([], misses, "必带底图却可直接提交：\n" + "\n".join(misses))


if __name__ == "__main__":
    unittest.main(verbosity=2)
