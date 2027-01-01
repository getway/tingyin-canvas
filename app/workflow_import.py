# -*- coding: utf-8 -*-
# hardcode-audit: data-layer —— 协议/分类/变量表本身是数据，审计跳过
"""导入 ComfyUI 工作流，注册成目录里的一个模型（`/api/gen/tasks` 直接按 model_id 调）。

分工：结构转换在 `workflow_ui`，参数分类在 `workflow_probe`，契约落盘在 `workflow_build`；
这里只负责三件"导入必须有、别处不该管"的事：

  1. 命名与落盘：`workflows/imported/<slug>.json` + 同名 `.config.json`（原子写）。
  2. 目录登记：`data/gen_catalog.json` 里加一条 comfy-local 模型，参数/素材槽从契约派生，
     前端照声明渲染，不用再改代码。
  3. 幂等与撤下：同 id 重导默认拒绝（要覆盖得显式 `overwrite`）；撤下只摘目录登记，
     工作流文件保留（用户的模板不能被一个接口请求删掉）。

工作流文件按**原样**保存（模型文件名里的占位符不展开）：`workflows.load` 与契约加载都会
走 `workflow_models.localize`，这样同一份导入在别的机器上换个 `.env` 就能跑。
"""
from __future__ import annotations

import json
import os
import re
import sys
import time
import uuid
from typing import Any, Optional

from .workflow_request import (CANVAS_INPUT_ALIASES, REF_LOADERS, SINGLE_VARS,  # noqa: F401
                              _indexed_slots, _max_node_id, request_of)
from . import (comfy, config, gen_catalog, import_hooks, node_meta, workflow_build,
               workflow_custom, workflow_models, workflow_probe, workflow_spec, workflow_ui,
               workflow_vars)

IMPORT_DIR = config.WORKFLOW_DIR / "imported"
TRASH_DIR = IMPORT_DIR / ".trash"
MODEL_PREFIX = "custom/"
SLUG_RE = re.compile(r"[^a-zA-Z0-9_\-\u4e00-\u9fa5]+")
MAX_SLUG = 40
MAX_BYTES = 8 * 1024 * 1024
MODEL_EXTS = (".safetensors", ".pth", ".ckpt", ".pt", ".bin", ".gguf", ".onnx")
OUT_KIND = {"image": ("image", "image"), "video": ("video-generic", "video"),
            "audio": ("audio", "audio")}
MEDIA_TYPE = {"image": "images", "video": "videos", "audio": "audios"}
VAR_PREFIX = {"images": "ref_image_", "videos": "ref_video_", "audios": "ref_audio_"}
# 单值素材槽只有一份表：`workflow_spec.SINGLE_SLOT_VARS`。这里以前抄了一份同内容的
# 常量，加一个变量就得改两处，漏了就是「导入时认得、提交时丢了」。


class ImportFailure(ValueError):
    """导入请求不合法（格式、命名、重复、超限）。路由层统一转 400。"""


# ---------------------------------------------------------------- 读入与转换

def parse_document(data: Any) -> tuple[dict, list[str]]:
    """任意工作流 JSON → (API 节点图, 转换提示)。兼容 UI 格式与 API 格式。

    两条路都要过控件体检：UI 格式在 `to_api` 里按控件声明查，API 格式已经是
    节点图（`is_api_format` 直接放行），只能靠 `check_api_widgets` 按值类型查
    —— 漏掉后者就是 `moss--api.json` 那次错位一路走到 ComfyUI 才报错的成因。

    这里**不补**节点新加的必填项：导入不该依赖 ComfyUI 在线（同一份 JSON 在没开
    执行端的机器上也要能预览）。补默认值放在提交前（`comfy.fill_required_defaults`），
    那时节点表一定在手里。
    """
    try:
        workflow_ui.reject_subgraphs(data)
        if workflow_probe.is_api_format(data):
            data = workflow_probe.strip_meta(data)
            workflow_ui.check_api_widgets(data)
            return data, []
        return workflow_ui.to_api(data)
    except workflow_ui.UIError as exc:
        raise ImportFailure(str(exc)) from exc


def read_bytes(payload: bytes) -> dict:
    if len(payload) > MAX_BYTES:
        raise ImportFailure(f"工作流文件超过 {MAX_BYTES // 1024 // 1024} MB")
    try:
        data = json.loads(payload.decode("utf-8-sig"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ImportFailure(f"不是合法的 JSON：{exc}") from exc
    if not isinstance(data, dict) or not data:
        raise ImportFailure("工作流内容为空")
    return data


# ---------------------------------------------------------------- 契约与目录条目

def slug_of(name: str) -> str:
    """文件名用的 slug：允许中文，用户能看懂是哪个模板。"""
    text = SLUG_RE.sub("-", str(name or "").strip()).strip("-.")
    return (text[:MAX_SLUG] or f"wf-{uuid.uuid4().hex[:8]}").strip("-.")


def ascii_slug(name: str) -> str:
    """模型 id 用的 slug：只留 ASCII。

    id 会出现在 URL、curl、终端里，中文 id 到处要转义；标题照样可以是中文（label 用它）。
    """
    text = re.sub(r"[^a-z0-9_-]+", "-", str(name or "").strip().lower()).strip("-")
    return (text[:MAX_SLUG] or f"wf-{uuid.uuid4().hex[:8]}").strip("-")


def _param_decl(entry: dict) -> Optional[dict]:
    defn = entry["def"]
    kind = str(defn.get("type") or "text")
    if kind in ("image", "video", "audio"):
        return None
    decl = {
        "label": defn.get("label") or entry["name"],
        "type": ("select" if kind == "enum" else
                 "switch" if kind == "bool" else
                 "number" if kind in ("int", "float", "number") else "text"),
    }
    for key in ("default", "min", "max", "step"):
        if defn.get(key) is not None:
            decl[key] = defn[key]
    if defn.get("options"):
        decl["options"] = list(defn.get("options") or [])
        decl["type"] = "select"
    if defn.get("group"):
        decl["group"] = str(defn["group"])
    if defn.get("widget"):
        decl["widget"] = str(defn["widget"])
    if defn.get("note"):
        decl["hint"] = defn["note"]
    return decl


def parameter_decls(contract: dict) -> dict[str, dict]:
    """契约 → 前端参数下拉用的声明（素材槽不进 params，进 inputs）。

    `ui.labels` / `ui.defaults` 是导入时「参数映射」写下的用户覆盖（按
    `节点.输入` 索引）：标准变量的 label 来自变量表、改不动，所以把用户起的
    中文名放在展示层，这里统一覆盖，画布 / 应用页 / 设计器才不会各叫各的。
    """
    table = workflow_vars.workflow_vars()
    ui = contract.get("ui") or {}
    labels = ui.get("labels") or {}
    defaults = ui.get("defaults") or {}
    # 同名参数消歧用的素材名：节点 → lora_name（同一预设落到两个 LoRA 节点时，
    # 两个都叫「LoRA 强度」没法用，用各自挂的 LoRA 文件名区分）。
    lora_names = {str(item.get("node")): str(item.get("value") or "")
                  for item in contract.get("locked") or []
                  if str(item.get("input") or "") == "lora_name"}
    field_groups = ui.get("field_groups") or {}
    widgets = ui.get("widgets") or {}
    rows: list[tuple[str, dict, Any]] = []
    for item in contract.get("standard") or []:
        defn = dict(table.get(item["var"]) or {})
        # 契约里带模板原值（导入反推写入）就用它：表单预填的是这份模板的真实默认，
        # 不是变量表里那一份通用默认——两者经常不一样（比如像素 1.0 vs 0.7）。
        if item.get("kind") != "slot" and item.get("default") is not None:
            defn["default"] = item["default"]
        # 条目覆盖层（导入映射里改的范围/枚举/分组）盖过变量表
        for key in ("label", "min", "max", "step", "options", "group"):
            if item.get(key) is not None:
                defn[key] = item[key]
        fid = f"{item.get('node')}.{item.get('input')}"
        if labels.get(fid):
            defn["label"] = str(labels[fid])[:40]
        if defaults.get(fid) is not None:
            defn["default"] = defaults[fid]
        if field_groups.get(fid):
            defn["group"] = str(field_groups[fid])
        if widgets.get(fid):
            defn["widget"] = str(widgets[fid])
        rows.append((item["var"], {"name": item["var"], "def": defn}, item.get("node")))
    for item in contract.get("custom") or []:
        fid = f"{item.get('node')}.{item.get('input')}"
        decl_src = dict(item)
        if labels.get(fid):
            decl_src["label"] = str(labels[fid])[:40]
        if defaults.get(fid) is not None:
            decl_src["default"] = defaults[fid]
        if field_groups.get(fid):
            decl_src["group"] = str(field_groups[fid])
        if widgets.get(fid):
            decl_src["widget"] = str(widgets[fid])
        rows.append((item["id"], {"name": item["id"], "def": decl_src}, item.get("node")))
    out: dict[str, dict] = {}
    for name, entry, _node in rows:
        decl = _param_decl(entry)
        if decl:
            out[name] = decl
    _disambiguate_labels(out, rows, lora_names)
    return out


def _disambiguate_labels(out: dict[str, dict], rows: list, lora_names: dict) -> None:
    """同名参数并列时加后缀：优先用节点挂的 LoRA 文件名，否则用节点号。"""
    counts: dict[str, int] = {}
    for decl in out.values():
        counts[decl["label"]] = counts.get(decl["label"], 0) + 1
    for name, _entry, node in rows:
        decl = out.get(name)
        if not decl:
            continue
        label = decl["label"]
        if counts.get(label, 0) < 2:
            continue
        raw = lora_names.get(str(node or ""), "")
        stem = re.sub(r"\.(safetensors|pth|ckpt|pt|bin|gguf|onnx)$", "", raw, flags=re.I)
        stem = stem.replace("\\", "/").split("/")[-1] if stem else ""
        suffix = stem or f"节点 {node}" if node else name
        if suffix:
            decl["label"] = f"{label} · {suffix}"


def media_slots(contract: dict) -> dict[str, dict]:
    """契约 → 素材槽声明：能收几条 + 每条的真实槽名。

    槽名必须来自契约（input_image / ref_image_1…），不能猜——应用页表单按这个名字
    提交 refs，猜错一个字后端就会 400。**顺序 = standard 的声明顺序**，与
    `workflow_spec.slot_order` / 窄接口落槽完全同源：第 1 张素材必须对应
    `<Picture 1>`。以前写成「编号槽在前、语义槽补位」，qwen 编辑的目录就声明成
    [ref_image_2, ref_image_3, input_image]，前端按它映射，P1 直接落进 ref_image_2。
    """
    out: dict[str, dict] = {}
    for bucket, prefix in VAR_PREFIX.items():
        slots: list[str] = []
        for item in contract.get("standard") or []:
            var = str(item.get("var") or "")
            if not var:
                continue
            # 专用通道变量（接续源）**不进**批量桶：它在 `request.refs` 里是独立的
            # 单值桶，混进 videos 的槽位顺序会让第 1 条参考视频错位一格，而它自己
            # 永远等不到文件——应用页没有入口，点运行必被契约判「缺必填素材」。
            if var in workflow_spec.DEDICATED_REF_VARS:
                continue
            if (var.startswith(prefix) and var[len(prefix):].isdigit()) \
                    or var in SINGLE_VARS[bucket]:
                slots.append(var)
        if slots:
            out[bucket] = {"label": {"images": "参考图", "videos": "参考视频",
                                     "audios": "参考音频"}[bucket],
                           "max": len(slots),
                           "accept": bucket[:-1],
                           "slots": slots}
    # 专用通道各成一个上传区（单个文件）。桶名 = 契约变量名，提交时顶层同名键直落。
    for item in contract.get("standard") or []:
        var = str(item.get("var") or "")
        accept = workflow_spec.bucket_of_var(var)
        if var not in workflow_spec.DEDICATED_REF_VARS or not accept:
            continue
        if str(item.get("kind") or "") not in ("", "slot"):
            continue
        out[var] = {"label": workflow_spec.SINGLE_SLOT_LABELS.get(var, var),
                    "max": 1, "accept": accept[:-1], "slots": [var], "single": True}
    return out


# 画布 values 的键 → 契约里可能叫什么（顺序即优先级）。
# 画布只递这几个语义名，落到哪个节点由契约决定 —— 统一从这里过一遍，
# 就不会出现「画布传 duration、模板叫 duration_seconds」这种静默丢参数。
# megapixels 也在内：mj-krea 这类模板的尺寸全靠「比例 + 百万像素」两个变量表达
# （节点里没有裸的 width/height），漏了它 writes 就不含清晰度，画布参数条
# 会把「清晰度由模板固定」摆出来——而模板明明开放了这个变量。


def _is_pure_postprocess(workflow: Optional[dict]) -> bool:
    """工作流是不是「纯后处理」（超分/放大/精修）：有后处理节点、没有任何采样器。

    为什么不看输出类型：`OUT_KIND` 只按产物是图/视频定 kind，纯超分工作流因此
    全被判成 `image`，混进画布的选模型列表（那里按 kind=upscale 排除后处理），
    用户还以为它是「另一种生图模型」。导入时就认出来，一处定口径：
      · 自动不进生成模型列表；
      · 自动进工具槽位的候选（tool_links 的 kinds=["upscale"]）。
    判据复用 `workflow_probe` 的两份提示词清单，不在本模块另抄一份。
    有采样器就不算 —— 「生成+放大」的混合模板仍是生成模型，别误伤。
    """
    if not isinstance(workflow, dict) or not workflow:
        return False
    types = [str(n.get("class_type") or "") for n in workflow.values()
             if isinstance(n, dict)]
    has_sampler = any(any(h.lower() in t.lower() for h in workflow_probe.SECOND_SAMPLE_HINTS)
                      for t in types)
    if has_sampler:
        return False
    return any(any(h.lower() in t.lower() for h in workflow_probe.SECOND_POST_HINTS)
               for t in types)


def catalog_entry(model_id: str, slug: str, title: str, contract: dict,
                  workflow: Optional[dict] = None) -> dict:
    primary = (contract.get("outputs") or {}).get("primary") or {}
    kind, mode = OUT_KIND.get(str(primary.get("kind") or ""), ("image", "image"))
    if kind in ("image", "video-generic") and _is_pure_postprocess(workflow):
        # 后处理不是生成模型；kind 归一到 upscale，mode 保持产物类型不变
        kind = "upscale"
    entry = {
        "id": model_id,
        "provider": "comfy-local",
        "kind": kind,
        "label": title,
        "note": "导入的 ComfyUI 工作流（参数由契约自动反推）",
        "workflow": f"imported/{slug}.json",
        "contract": f"imported/{slug}.config.json",
        "mode": mode,
        "params": parameter_decls(contract),
        "inputs": media_slots(contract),
        "capabilities": {"imported": True},
        "pinned": {"rev": time.strftime("%Y-%m-%d"), "source": "imported"},
    }
    if isinstance(workflow, dict) and workflow:
        # 有工作流才能算出加载节点编号；没有就留空，执行时如实报「组装不出」
        entry["request"] = request_of(contract, workflow)
    return entry


def _sanitize_custom(contract: dict, notes: list[str]) -> None:
    """把反推出来但不合规的 custom 条目降级成 locked。

    反推是猜的：拿不到预设的字段、绑了同名预设的第二个节点、label 与预设打架，
    都可能出来一条过不了 `workflow_custom.validate` 的条目。整份契约因为一条参数
    报废是最差的体验（页面只会看到一个 500），所以逐条校验、不合规的就地降级为
    「保持模板原值」，并把这句原因写进 notes 和 locked.reason。
    """
    keep: list[dict] = []
    taken = {(str(item.get("node")), str(item.get("input")))
             for item in contract.get("locked") or []}
    for item in contract.get("custom") or []:
        name = str(item.get("id") or "")
        try:
            workflow_custom.validate(name, item)
        except workflow_vars.SpecError as exc:
            key = (str(item.get("node") or ""), str(item.get("input") or ""))
            if key not in taken:
                taken.add(key)
                contract.setdefault("locked", []).append({
                    "node": key[0], "input": key[1], "value": item.get("default"),
                    "reason": f"参数 {name} 不合规（{exc}），保持模板原值",
                })
            notes.append(f"参数 {name} 无法作为可调项（{exc}），已改为固定模板原值")
        else:
            keep.append(item)
    contract["custom"] = keep


def _strip_slot_defaults(contract: dict, notes: list[str]) -> None:
    """素材槽不带源工作流的本地文件名默认值。

    `ref_image_1` / `ref_audio_1` 这类 kind=slot 的条目，反推时会把工作流里
    写死的 LoadImage / LoadAudio 文件名（如 ggmv_identity.png）当成默认值写进契约。
    那份文件属于原作者的工作目录，新用户既没有也不该被提示去填；槽位本就该由
    应用页的上传区在运行时提供。留着它只会让应用页参数列表多出一个假必填项。
    """
    cleared = 0
    for item in contract.get("standard") or []:
        if not isinstance(item, dict) or str(item.get("kind") or "") != "slot":
            continue
        if item.get("default") not in (None, ""):
            item.pop("default", None)
            cleared += 1
    if cleared:
        notes.append(f"已清掉 {cleared} 个参考素材槽的模板默认文件名（由应用页上传区提供）")


def build_contract(workflow: dict, slug: str, title: str, profile: str = "") -> tuple[dict, list[str]]:
    """反推契约（不写盘）。notes 里是分类过程中的解释，直接回给调用方。"""
    # 把「已经在内存里的节点表」灌进分类索引（不联网）：autogrow 上限、加载器字段名
    # 都以机器声明为准，导入时能拿到就不用退回数据文件里的那几条兜底。
    node_meta.warm()
    workflow_build.take_notes()
    contract = workflow_build.build_config(
        workflow, title=title, name=f"imported/{slug}.json",
        profile_name=profile or None,
    )
    notes = workflow_build.take_notes()
    _sanitize_custom(contract, notes)
    _strip_slot_defaults(contract, notes)
    if not contract.get("standard") and not contract.get("custom"):
        raise ImportFailure("这个工作流没有可暴露的参数（提示词/尺寸都没有），无法作为模型调用")
    if not (contract.get("outputs") or {}).get("primary"):
        notes.append("没找到 SaveImage / SaveVideo / SaveAudio 输出节点：产物可能落不到 assets/output")
        # 名字像落盘节点却没被认出来（`ImageSaver` 这类第三方写法）：把类名直接
        # 报给用户，比一句「没找到输出节点」好查——他能确定到底该补哪个进名单。
        odd = sorted({str((node or {}).get("class_type") or "")
                      for node in (workflow or {}).values()
                      if isinstance(node, dict)
                      and workflow_probe.looks_like_save_node(node.get("class_type"))})
        if odd:
            notes.append("这些节点像落盘节点但没被识别（产物可能收不到）："
                         + "、".join(odd[:5])
                         + "。要支持它请把类名反馈给维护者加进识别名单")
    # 落盘前先按真实契约解析一遍：反推的条目可能还有 locked 与 standard 撞车这类
    # 结构问题，这里挡住比等用户点开模型再 500 好查得多。
    try:
        workflow_spec.parse(contract)
    except workflow_vars.SpecError as exc:
        raise ImportFailure(f"反推出来的契约不成立：{exc}。可在专家模式里手改契约后再导入") from exc
    return contract, notes


def _safe_report(config: dict) -> str:
    """汇报文字只是给人看的；自定义契约缺一两个可选字段也不该把导入打成 500。"""
    try:
        return workflow_build.report(config)
    except (KeyError, TypeError, ValueError) as exc:
        return f"（契约摘要生成失败：{exc}；不影响导入）"


def _orphan_bindings(workflow: dict, contract: dict) -> list[str]:
    """提示词接到了「没人引用的节点」上：用户写什么都不会生效，而且不报错。

    真实事故（mj-krea 导入模板）：`prompt` 变到节点 1064（一个孤立的 CR Prompt Text），
    真正的正向提示词在 1073 且被写进 `locked`，于是不管输入什么，出来的都是模板里那句
    "帽檐下的休憩 / 咖啡店女孩"。这类问题在跑之前完全看不出来，所以导入时就要说。
    """
    refs: set[str] = set()
    for node in (workflow or {}).values():
        for value in ((node or {}).get("inputs") or {}).values():
            if isinstance(value, list) and len(value) == 2 and str(value[0]) in workflow:
                refs.add(str(value[0]))
    found: list[str] = []
    layers = ("standard", "custom")
    for layer in layers:
        for item in contract.get(layer) or []:
            name = str(item.get("var") or item.get("id") or "")
            if name not in ("prompt", "negative_prompt"):
                continue
            node = str(item.get("node") or "")
            if node and node not in refs and len(workflow) > 1:
                found.append(f"{name} 接在节点 {node} 上，但没有任何节点引用它")
    return found


def _model_warnings(workflow: dict, contract: Optional[dict] = None) -> dict:
    """导入后能不能真跑：缺哪些权重、哪些占位符还没配。

    导入本身不拦（ComfyUI 可能没开、模型可能后装），但要把话说在前面——
    "导入成功，跑起来报 Value not in list"是最难查的一类问题。
    """
    unmapped = workflow_models.unresolved(workflow)
    orphans = _orphan_bindings(workflow, contract or {})
    localized = workflow_models.localize(workflow)
    missing: list[str] = []
    try:
        info = comfy.object_info()
    except Exception:  # noqa: BLE001 - 离线就不判断，只是少一条提示
        return {"unmapped": unmapped, "orphans": orphans, "missing": [],
                "missing_nodes": [], "checked": False}
    # 节点类缺失比模型缺失更致命：整张图根本提交不上去（ComfyUI 报 missing node type）。
    # 以前只比模型文件，用户导入一份依赖自定义节点的工作流，要等到点生成才知道。
    known = set(info.keys()) if isinstance(info, dict) else set()
    missing_nodes = sorted({
        str((node or {}).get("class_type") or "")
        for node in (localized or {}).values()
        if isinstance(node, dict) and str(node.get("class_type") or "") not in ("", "Reroute")
        and str(node.get("class_type") or "") not in known
    })
    for node_id, node in (localized or {}).items():
        klass = str((node or {}).get("class_type") or "")
        for name, value in ((node or {}).get("inputs") or {}).items():
            if not workflow_probe.is_model_file(value):
                continue
            try:
                options = comfy.input_options(klass, name)
            except Exception:  # noqa: BLE001
                continue
            # 只有"下拉里全是模型文件"的输入才值得比对：weight_dtype 这种枚举也接受
            # .safetensors 结尾的字符串，比对下去会把占位符误报成缺模型。
            if not any(workflow_probe.is_model_file(item) for item in options):
                continue
            if value not in options:
                missing.append(f"{node_id}.{name} = {value}")
    return {"unmapped": unmapped, "orphans": orphans, "missing": missing,
            "missing_nodes": missing_nodes, "checked": True}


def _file_owner(rows: list[dict], rel: str, model_id: str = "") -> str:
    """哪个模型登记着这份工作流文件（跳过 `model_id` 自己，那是要覆盖的对象）。

    撤下模型时 `remove()` 默认**保留** `imported/<slug>.json`（用户的模板不能被一个
    接口请求删掉），于是这个文件会变成没人认领的孤儿。孤儿不该拦住同名重新导入——
    2026-11-28 现场：删掉「Krea2 高清生图」再导同一份，撞的其实是这个文件，
    提示却写成「已有一个同名模型」，用户删了几次都在原地打转。
    """
    for row in rows:
        if not isinstance(row, dict) or str(row.get("id") or "") == model_id:
            continue
        if str(row.get("workflow") or "") == rel:
            return str(row.get("id") or "")
    return ""


def _stash_file(path) -> str:
    """把 imported/ 里的旧文件挪进 .trash（R2：不真删）。返回新文件名，失败返回空串。

    失败不当致命错误：`_atomic_write` 本来就是 tmp + os.replace，覆盖得掉就直接覆盖，
    用户要的是「同一份东西重新接入」，不该被一个挪不动的旧文件卡住。
    """
    try:
        TRASH_DIR.mkdir(parents=True, exist_ok=True)
        stamp = time.strftime("%Y%m%d-%H%M%S")
        target = TRASH_DIR / f"{path.stem}.{stamp}-{uuid.uuid4().hex[:4]}{path.suffix}"
        os.replace(path, target)
        return target.name
    except OSError:
        return ""


def _existing(model_id: str, slug: str) -> dict:
    """预览时先说清「会撞上谁」，别让用户点了「接入」才拿到 400。

    三类情况分开报：模型 id 已登记（覆盖会替换那张卡片）、工作流文件被**别的模型**
    用着（真冲突）、文件在但没人登记（上次撤下留下的孤儿，重导直接覆盖）。
    """
    out = {"model_id": "", "label": "", "workflow_file": "", "file_owner": "",
           "leftover_file": "", "model_conflict": False, "file_conflict": False,
           "conflict": False}
    try:
        rows = _catalog_read().get("models") or []
    except ImportFailure:
        rows = []
    for row in rows:
        if isinstance(row, dict) and str(row.get("id") or "") == model_id:
            out["model_id"] = model_id
            out["label"] = str(row.get("label") or "")
            out["model_conflict"] = True
            break
    rel = f"imported/{slug}.json"
    if (IMPORT_DIR / f"{slug}.json").is_file():
        out["workflow_file"] = rel
        # file_conflict 沿用旧口径「同名文件已登记给某个模型」（含自己，e2e c74 依赖它）；
        # 真正会挡住写入的是 file_owner —— 别人占着。孤儿文件两边都为空，可直接覆盖。
        out["file_conflict"] = bool(_file_owner(rows, rel))
        out["file_owner"] = _file_owner(rows, rel, model_id)
        out["leftover_file"] = "" if out["file_conflict"] else rel
    out["conflict"] = bool(out["model_conflict"] or out["file_conflict"])
    return out


def preview(data: Any, title: str = "", profile: str = "") -> dict:
    """只探测不落盘：返回会写成什么样，给「导入前看一眼」。"""
    fmt = "api" if workflow_probe.is_api_format(data) else "ui"
    workflow, notes = parse_document(data)
    slug = slug_of(title or "preview")
    contract, more = build_contract(workflow, slug, title or slug, profile)
    model_id = MODEL_PREFIX + ascii_slug(title or slug)
    return {
        "format": fmt,
        "slug": slug,
        "model_id": model_id,
        "existing": _existing(model_id, slug),
        "nodes": len(workflow),
        "contract": {key: contract.get(key) for key in
                     ("spec_version", "title", "profile", "outputs", "custom_quota")},
        "params": parameter_decls(contract),
        "inputs": media_slots(contract),
        "locked": [{"node": item["node"], "input": item["input"]}
                   for item in contract.get("locked") or []],
        "models": _model_warnings(workflow, contract),
        "report": _safe_report(contract),
        "notes": notes + more,
    }


# ---------------------------------------------------------------- 落盘

def _replace_retry(tmp, path, tries: int = 5) -> None:
    """Windows 上 os.replace 会撞上「别人正打开着目标文件」的瞬时拒绝（WinError 5）。

    杀软在扫新写的 json、另一个进程正在读这个文件、编辑器开着，都会被算成「拒绝访问」，
    而且下一个 tick 就好了 —— 这跟「目录只读 / 没 ACL 权限」是两回事，但报错长得一样。
    所以只对 PermissionError 重试几次（最多约 1.5 秒），真没权限时照旧抛出去。
    不去吞别的 OSError：磁盘满、路径非法这些重试一百次也没用。
    """
    for attempt in range(1, tries + 1):
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            if attempt >= tries:
                raise
            time.sleep(0.15 * attempt)


def _atomic_write(path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{uuid.uuid4().hex[:8]}.tmp")
    try:
        with open(tmp, "w", encoding="utf-8") as handle:
            handle.write(text)
        _replace_retry(tmp, path)
    except OSError as exc:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass
        raise ImportFailure(f"写文件失败：{exc}") from exc


def _catalog_read() -> dict:
    path = config.GEN_CATALOG_FILE
    if not path.is_file():
        return {}
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, json.JSONDecodeError) as exc:
        raise ImportFailure(f"模型目录文件读不了：{exc}") from exc
    return data if isinstance(data, dict) else {}


def _catalog_write(models: list[dict]) -> None:
    data = _catalog_read()
    data["models"] = models
    _atomic_write(config.GEN_CATALOG_FILE, json.dumps(data, ensure_ascii=False, indent=2))


def imported_models() -> list[dict]:
    return [row for row in _catalog_read().get("models") or []
            if isinstance(row, dict) and str(row.get("id") or "").startswith(MODEL_PREFIX)]


def validate_contract(raw: Any, slug: str, title: str) -> dict:
    """专家模式允许自带契约（而不是自动反推）。校验走 workflow_spec.parse，
    写错一处就给一条能照着改的消息，不让坏契约静默落盘。"""
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise ImportFailure(f"自定义契约不是合法的 JSON：{exc}") from exc
    if not isinstance(raw, dict) or not raw:
        raise ImportFailure("自定义契约是空的，或不是对象")
    cfg = dict(raw)
    cfg.setdefault("spec_version", workflow_spec.SPEC_VERSION)
    for key, fallback in (("locked", []), ("standard", []), ("custom", []),
                          ("outputs", {}), ("expose_extra", []), ("profile", ""),
                          ("custom_quota", workflow_custom.DEFAULT_QUOTA)):
        cfg.setdefault(key, fallback)
    for item in cfg.get("standard") or []:
        if isinstance(item, dict):
            item.setdefault("scale", {"kind": "identity"})
    cfg["title"] = title or str(cfg.get("title") or "")
    cfg["workflow"] = f"imported/{slug}.json"
    try:
        parsed = workflow_spec.parse(cfg)
    except (workflow_spec.SpecError, ValueError, KeyError, TypeError) as exc:
        detail = exc.detail().get("message") if hasattr(exc, "detail") else str(exc)
        raise ImportFailure(f"自定义契约不合法：{detail}") from exc
    for text in parsed.get("warnings") or []:
        workflow_build.note(f"契约提示：{text}")
    return cfg


def import_workflow(data: Any, model_id: str = "", title: str = "", name: str = "",
                    profile: str = "", overwrite: bool = False,
                    tags: Any = None, description: str = "", cover: str = "",
                    contract: Any = None, auto_design: bool = False) -> dict:
    """导入并注册。返回 {model, workflow, contract_bytes, report, notes}。

    `contract` 只给「专家模式」用：传了就按用户写的契约落盘，跳过自动反推；
    `auto_design` 让导入顺带生成一版面板（按分类内核的建议），省掉「导完再去设计器
    逐项点」这一步；不给（脚本 / 画布 / 老接口）行为完全不变。
    """
    workflow, notes = parse_document(data)
    slug = slug_of(name or title or model_id.split("/")[-1])
    label = str(title or name or slug)
    raw_id = str(model_id or "").strip()
    if raw_id.startswith(MODEL_PREFIX):
        raw_id = raw_id[len(MODEL_PREFIX):]
    final_id = MODEL_PREFIX + ascii_slug(raw_id or label)
    rows = [row for row in _catalog_read().get("models") or [] if isinstance(row, dict)]
    if final_id in {row.get("id") for row in rows
                    if str(row.get("id") or "").startswith(MODEL_PREFIX)} and not overwrite:
        raise ImportFailure(f"模型 {final_id} 已存在；要覆盖请带 overwrite=true")

    if contract is not None:
        cfg, more = validate_contract(contract, slug, label), []
        more.append("使用了专家模式提供的自定义契约（跳过自动反推）")
        if not (cfg.get("standard") or cfg.get("custom")):
            raise ImportFailure("自定义契约里没有可调参数，接入后没法用")
    else:
        cfg, more = build_contract(workflow, slug, label, profile)
    auto_stats = None
    if auto_design and contract is None:
        try:
            auto = import_hooks.call("autopanel", workflow, {"workflow": f"imported/{slug}.json"},
                                     str(cfg.get("profile") or ""), cfg)
            cfg = auto["contract"]
            auto_stats = auto["stats"]
            more.append("已按建议自动适配面板：开放 %d 项（标准 %d / 自定义 %d）、固定 %d、隐藏 %d"
                        % (auto_stats.get("open", 0), auto_stats.get("standard", 0),
                           auto_stats.get("custom", 0), auto_stats.get("fixed", 0),
                           auto_stats.get("hidden", 0)))
            more.extend(auto.get("warnings") or [])
        except Exception as exc:  # noqa: BLE001 - 适配失败不该让导入失败
            more.append("自动适配面板失败（保留自动反推结果）：" + str(exc))
    # 素材槽不带原作者机器上的文件名：专家契约与 auto_design 走的是另一条路，
    # 以前只清自动反推那份，于是 `新手-视频应用` 的 ref_audio_1 带着
    # `ggmv_drive_A.wav` 进了目录，用户以为那是必填项（2026-12-08 审计）。
    _strip_slot_defaults(cfg, more)
    wf_path = IMPORT_DIR / f"{slug}.json"
    cfg_path = IMPORT_DIR / f"{slug}.config.json"
    if wf_path.is_file() and not overwrite:
        # 文件还在、目录里却没人登记它 = 上次「撤下模型」留下的孤儿（remove 默认保留文件）。
        # 这不是冲突：用户要的就是同一份东西重新接回来。旧文件挪进 .trash 再写。
        owner = _file_owner(rows, f"imported/{slug}.json", final_id)
        if owner:
            raise ImportFailure(
                f"工作流文件 imported/{slug}.json 正被模型 {owner} 用着；"
                f"换个名字，或带 overwrite=true 覆盖")
        stashed = _stash_file(wf_path)
        more.append("上次撤下的同名工作流文件已挪进 imported/.trash："
                    + stashed if stashed else
                    "上次撤下的同名工作流文件挪不动（被占用），本次直接覆盖")

    _atomic_write(wf_path, json.dumps(workflow, ensure_ascii=False, indent=1))
    _atomic_write(cfg_path, json.dumps(cfg, ensure_ascii=False, indent=2))

    entry = catalog_entry(final_id, slug, label, cfg, workflow)
    if description:
        entry["description"] = str(description).strip()[:300]
    tag_list = normalize_tags(tags)
    if tag_list:
        entry["tags"] = tag_list
    cover_url = _normalize_cover(cover)
    if cover_url:
        entry["cover"] = cover_url
    rows = [row for row in rows if row.get("id") != final_id] + [entry]
    _catalog_write(rows)
    # 接进来就体检一次：用户不必点「检查」才知道缺节点/缺权重。
    # 只吃内存里已有的节点表（上面 `_model_warnings` 刚拉过），不为体检多等一次网络；
    # 体检出问题不影响导入结果 —— 它是提示，不是前置条件。
    try:
        health = import_hooks.call("health_check", final_id, save=True, allow_network=False)
    except Exception:  # noqa: BLE001 - 体检坏了不能让导入失败
        health = {}
    return {
        "model": entry,
        "workflow": f"imported/{slug}.json",
        "contract": f"imported/{slug}.config.json",
        "auto": auto_stats,
        "models": _model_warnings(workflow, cfg),
        "report": _safe_report(cfg),
        "health": health,
        "notes": notes + more,
    }


def normalize_tags(tags: Any) -> list[str]:
    """标签：字符串按逗号/空白切，列表逐个收；去重、去空、限长限量。"""
    if isinstance(tags, str):
        tags = re.split(r"[,，、\s]+", tags)
    if not isinstance(tags, list):
        return []
    out: list[str] = []
    for tag in tags:
        text = str(tag or "").strip()[:16]
        if text and text not in out:
            out.append(text)
    return out[:8]


def _normalize_cover(value: Any) -> str:
    """效果示例图：必须是本站素材 URL（/assets/…）或空。别的路径一律不收，
    否则目录就变成了任意图片外链的存放处。"""
    text = str(value or "").strip()
    if not text:
        return ""
    if not text.startswith("/assets/") or ".." in text:
        raise ImportFailure("效果示例图要先上传（/api/upload），只接受 /assets/ 开头的本站地址")
    return text


def _spec_entries_of(model: dict) -> set:
    """契约参数名集合；读不到契约就返回空集（默认值编辑时按声明里的键兜底）。"""
    try:
        spec = workflow_spec.load(str(model.get("workflow") or ""))
    except Exception:  # noqa: BLE001 - 契约坏了不该把编辑接口打成 500
        return set()
    return set((spec.get("entries") or {}).keys())


def _set_builtin_cover(wanted: str, payload: dict, rows: list) -> dict:
    """内置/云端只读模型：只把效果示例与「是否上画布节点」写进覆盖层，别的一律拒绝。

    随版本分发的清单不能写，所以只往 data/gen_catalog.json 塞一条 {"id, cover, on_canvas}；
    gen_catalog 构建目录时按 id 把它盖到只读条目上，其余字段仍来自清单——升级
    不丢、也不会让人误以为这个模型能改名/停用/改参数。只认 cover / on_canvas，其他键拒绝。
    """
    extra = set(payload or {}) - {"cover", "on_canvas"}
    if extra:
        raise ImportFailure(
            f"{wanted} 是目录里的只读模型（随版本或云端目录下发），"
            "只能自定义效果示例或选择是否上画布节点，不能改名 / 停用 / 改参数；"
            f"本次多带了 {', '.join(sorted(extra))}。要定制请复制它的工作流后重新导入成 custom/* 模型")
    cover = _normalize_cover(payload.get("cover"))
    hit = next((row for row in rows if row.get("id") == wanted), None)
    if hit is None:
        hit = {"id": wanted}
        rows.append(hit)
    if cover:
        hit["cover"] = cover
    else:
        hit.pop("cover", None)
    if "on_canvas" in payload:
        if bool(payload.get("on_canvas")):
            hit.pop("on_canvas", None)      # true 是缺省值，不留覆盖行
        else:
            hit["on_canvas"] = False
    if len(hit) == 1:       # 只剩 id 的覆盖行没意义，删掉恢复清单默认
        rows.remove(hit)
    _catalog_write(rows)
    gen_catalog.invalidate()     # 目录缓存按 mtime 失效；显式清一把防同秒写入读到旧值
    return {"id": wanted, "cover": cover, "on_canvas": hit.get("on_canvas") is not False}


def update_model(model_id: str, payload: dict) -> dict:
    """编辑模型对外的「门面」：名称、说明、分类标记、参数默认值。

    分类标记与说明是给调用方（画布菜单、接入页、外部脚本）看的；默认值只有
    显式覆盖（default_overridden）才会在调用时注入，反推出来的默认值不动——
    否则导入一次就悄悄改了生成结果。
    """
    wanted = str(model_id or "").strip()
    rows = [row for row in _catalog_read().get("models") or [] if isinstance(row, dict)]
    hit = next((row for row in rows if row.get("id") == wanted), None)
    # 只读模型随版本发布，不属于用户数据：只开放效果示例（写进覆盖层），
    # 改名/停用/改参数仍拒绝，见 _set_builtin_cover。设过封面的内置模型在覆盖层
    # 里有一行 {id, cover}，没有 provider，也要走这条分流，否则第二次设/撤销封面
    # 会误落到下面的「不是导入的工作流」。只认 builtin/ 前缀，绝不碰用户导入模型
    # （gen_catalog.model 有去前缀的别名匹配，直接拿它判会把 custom/e2e-edit 误伤）。
    if wanted.startswith("builtin/"):
        return _set_builtin_cover(wanted, payload, rows)
    if not hit:
        raise ImportFailure(f"目录里没有这个模型：{wanted}")
    if str(hit.get("provider") or "") != "comfy-local":
        raise ImportFailure(f"{wanted} 不是导入的工作流，不能从这里编辑")

    if "label" in payload:
        label = str(payload.get("label") or "").strip()
        if not label:
            raise ImportFailure("名称不能为空")
        hit["label"] = label[:60]
    if "description" in payload:
        hit["description"] = str(payload.get("description") or "").strip()[:300]
    if "tags" in payload:
        hit["tags"] = normalize_tags(payload.get("tags"))
    if "enabled" in payload:
        hit["enabled"] = bool(payload.get("enabled"))
    if "cover" in payload:
        cover = _normalize_cover(payload.get("cover"))
        if cover:
            hit["cover"] = cover
        else:
            hit.pop("cover", None)
    if "on_canvas" in payload:
        if bool(payload.get("on_canvas")):
            hit.pop("on_canvas", None)          # true 是缺省值，不写冗余字段
        else:
            hit["on_canvas"] = False

    defaults = payload.get("defaults")
    if isinstance(defaults, dict) and defaults:
        entries = _spec_entries_of(hit)
        params = dict(hit.get("params") or {})
        for name, value in defaults.items():
            name = str(name)
            if entries and name not in entries:
                raise ImportFailure(f"契约里没有参数 {name}")
            decl = params.get(name)
            if not isinstance(decl, dict):
                continue
            if value is None or value == "":
                decl.pop("default", None)
                decl.pop("default_overridden", None)
            else:
                decl["default"] = value
                decl["default_overridden"] = True
        hit["params"] = params

    _catalog_write(rows)
    return hit


def remove(model_id: str, purge: bool = False) -> dict:
    """摘掉目录登记。`purge=true` 才把工作流文件挪进 imported/.trash（不真删）。"""
    wanted = str(model_id or "").strip()
    rows = [row for row in _catalog_read().get("models") or [] if isinstance(row, dict)]
    hit = next((row for row in rows if row.get("id") == wanted), None)
    # 内置模型设过效果示例后，覆盖层里只有 {id, cover}，没有 provider/workflow。
    # 这类行不能当导入工作流撤下（否则 _catalog_write 会删掉用户的封面），
    # 目录里仍是只读模型，按只读口径拒绝。
    is_builtin = gen_catalog.model(wanted) is not None
    if not hit or (is_builtin and str(hit.get("provider") or "") != "comfy-local"):
        if is_builtin:
            raise ImportFailure(
                f"{wanted} 是目录里的只读模型（随版本或云端目录下发），不能移除；"
                "画布菜单里的目录模板一直可用，不需要也不会占你的目录")
        if not hit:
            raise ImportFailure(f"目录里没有这个导入模型：{wanted}")
    if not str(hit.get("provider") or "") == "comfy-local":
        raise ImportFailure(f"{wanted} 不是导入的工作流，不能从这里撤下")
    _catalog_write([row for row in rows if row.get("id") != wanted])

    moved = []
    if purge:
        TRASH_DIR.mkdir(parents=True, exist_ok=True)
        stamp = time.strftime("%Y%m%d-%H%M%S")
        for rel in (hit.get("workflow"), hit.get("contract")):
            path = (config.WORKFLOW_DIR / str(rel or "")).resolve()
            if not rel or not path.is_file():
                continue
            try:
                os.replace(path, TRASH_DIR / f"{path.stem}.{stamp}{path.suffix}")
                moved.append(path.name)
            except OSError:
                continue
    return {"removed": wanted, "moved": moved,
            "note": "工作流文件已保留在 workflows/imported/（purge=true 才会挪进 .trash）"
                    if not purge else "文件已挪进 workflows/imported/.trash/"}


def duplicate_model(model_id: str, title: str = "") -> dict:
    """复制一个导入模板：工作流 + 契约各一份新文件，目录多一条登记。

    复制是为了在副本上改参数面/默认值而不动原模板，所以两份文件必须
    真独立（不是共用同一 workflow 路径）——共用路径的话改副本的契约
    会把原模板一起改掉。副本默认下线（enabled=false）：复制出来还没
    验过，不该直接出现在画布菜单里和原模板抢位置。
    """
    wanted = str(model_id or "").strip()
    rows = [row for row in _catalog_read().get("models") or [] if isinstance(row, dict)]
    hit = next((row for row in rows if row.get("id") == wanted), None)
    if not hit or str(hit.get("provider") or "") != "comfy-local":
        raise ImportFailure(f"目录里没有这个导入模型：{wanted}（内置模板请导出后重新导入再复制）")
    label = str(title or "").strip()[:60] or f"{hit.get('label') or wanted} 副本"
    base_slug = slug_of(label)
    slug, suffix = base_slug, 2
    existing_ids = {row.get("id") for row in rows}
    while (IMPORT_DIR / f"{slug}.json").is_file() \
            or (MODEL_PREFIX + ascii_slug(slug)) in existing_ids:
        slug = f"{base_slug}-{suffix}"
        suffix += 1
    new_id = MODEL_PREFIX + ascii_slug(slug)
    src_wf = config.WORKFLOW_DIR / str(hit.get("workflow") or "")
    src_cfg = config.WORKFLOW_DIR / str(hit.get("contract") or "")
    if not src_wf.is_file():
        raise ImportFailure(f"原模板的工作流文件不存在：{hit.get('workflow')}")
    try:
        workflow = json.loads(src_wf.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ImportFailure(f"原模板工作流读不了：{exc}") from exc
    contract: dict = {}
    if src_cfg.is_file():
        try:
            contract = json.loads(src_cfg.read_text(encoding="utf-8")) or {}
        except (OSError, json.JSONDecodeError):
            contract = {}
    if not contract:
        contract, _ = build_contract(workflow, slug, label)
    contract = dict(contract)
    contract["title"] = label
    contract["workflow"] = f"imported/{slug}.json"
    _atomic_write(IMPORT_DIR / f"{slug}.json",
                  json.dumps(workflow, ensure_ascii=False, indent=1))
    _atomic_write(IMPORT_DIR / f"{slug}.config.json",
                  json.dumps(contract, ensure_ascii=False, indent=2))
    entry = catalog_entry(new_id, slug, label, contract, workflow)
    for key in ("description", "tags", "cover"):
        if hit.get(key):
            entry[key] = hit[key]
    entry["enabled"] = False
    rows.append(entry)
    _catalog_write(rows)
    return {"model": entry, "workflow": f"imported/{slug}.json",
            "contract": f"imported/{slug}.config.json",
            "note": "副本已创建并默认下线，改好参数面后再上线到画布"}


def trial_sample(model_id: str, params: Optional[dict] = None,
                 inventory: Any = None) -> dict:
    """试运行小样：按小尺寸/低步数组装一遍并体检，不提交生成。

    真跑一次要占执行端几十秒到几分钟，改完参数面只想确认「契约还对得
    上、模型名认不认」时不该付这个代价。这里走与真提交同一条组装链
    （``workflows.build_workflow``），只把尺寸/步数/批量压到小样口径，
    组装成功 + 模型映射结果一起返回；要真出图去模型应用页点运行。
    """
    from . import workflow_model_map, workflows

    wanted = str(model_id or "").strip()
    row = gen_catalog.model(wanted)
    if not row or not row.get("workflow"):
        raise ImportFailure(f"目录里没有这个模型：{wanted}")
    # 小样口径：只覆盖契约里真有的变量，模板没有的就不硬塞（塞了会被
    # 契约判不支持参数）。用户传的 params 优先于小样默认。
    try:
        spec = workflow_spec.load(str(row["workflow"]))
        entries = set((spec.get("entries") or {}).keys())
    except Exception:  # noqa: BLE001 - 契约读不了时组装那步会给出正式错误
        entries = set()
    small = {"width": 512, "height": 512, "batch_size": 1, "steps": 4,
             "seed": 42, "duration_seconds": 2}
    vars_: dict[str, Any] = {key: value for key, value in small.items()
                             if key in entries}
    for key, value in (params or {}).items():
        if str(key) in entries:
            vars_[str(key)] = value
    try:
        workflow, meta = workflows.build_workflow(
            {"workflow": str(row["workflow"]), "vars": vars_})
    except Exception as exc:  # noqa: BLE001 - 组装失败就是小样结论，不抛 500
        detail = getattr(exc, "detail", None) or str(exc)
        return {"ok": False, "model_id": wanted, "submitted": False,
                "error": str(detail), "vars": vars_}
    mapping = workflow_model_map.match(workflow, inventory=inventory)
    unmatched = [item["value"] for item in mapping["rows"]
                 if item["status"] == "unmatched"]
    return {
        "ok": not unmatched, "model_id": wanted, "submitted": False,
        "nodes": len(workflow), "node_count": len(workflow), "vars": vars_,
        "unmatched_models": unmatched,
        "workflow_name": meta.get("workflow_name") or row["workflow"],
        "model_map": mapping,
        "note": ("小样组装成功（未提交生成）；模型名都认得，可去模型应用页真跑"
                 if not unmatched else
                 "小样组装成功但有模型名未命中清单：" + "、".join(unmatched)
                 + "；在导入页「模型映射」里选替代后保存"),
    }


def catalog_unused() -> list[dict]:
    """目录里指向不存在文件的历史条目，便于自查（不自动清理）。"""
    return [row for row in gen_catalog.models(provider="comfy-local")
            if not (config.WORKFLOW_DIR / str(row.get("workflow") or "")).is_file()]
