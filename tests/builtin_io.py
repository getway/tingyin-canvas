# -*- coding: utf-8 -*-
"""内置工作流出入参测试的公共工具（被 test_builtin_contracts / test_builtin_slots 共用）。

设计原则（对应 tests/测试样例规划.md §0.2）：
  期望值来自 **手写 fixture**（`tests/fixtures/builtin_io_expect.json`）与
  **模板原值 / `/object_info` 声明**，不用 `workflow_spec.load()` 的派生结果。
  否则契约解析一错，期望跟着错，测试永远绿——上一轮 `GetVideoComponents`
  被误判成加载器时，矩阵体检只报了一半就是这个原因。

只做三件事：造 refs、提交、把组装图里的落点读回来。
"""
from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any, Optional

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import gen_api, gen_catalog, node_meta, workflows  # noqa: E402

FIXTURE_PATH = ROOT / "tests" / "fixtures" / "builtin_io_expect.json"
SUFFIX = {"image": ".png", "video": ".mp4", "audio": ".wav"}
BUCKET_OF = {"image": "images", "video": "videos", "audio": "audios"}

FIXTURE: dict = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
APPS: dict = FIXTURE["apps"]
BUILTIN: list = json.loads(
    (ROOT / "workflows" / "_spec" / "builtin_apps.json").read_text(encoding="utf-8"))["apps"]
APP_BY_ID: dict = {str(a["id"]): a for a in BUILTIN}


# ------------------------------------------------------------------ fixture

def app_ids() -> list[str]:
    return list(APPS)


def row_of(app_id: str) -> dict:
    return APPS[app_id]


def workflow_name(app_id: str) -> str:
    return str(APPS[app_id]["workflow"])


def template_of(app_id: str) -> dict:
    return workflows.load(workflow_name(app_id))


def slots_of(app_id: str) -> dict:
    """按契约顺序的槽表（fixture 的 dict 顺序即契约原文顺序）。"""
    return APPS[app_id]["slots"]


def params_of(app_id: str) -> dict:
    return APPS[app_id]["params"]


def dedicated_of(app_id: str) -> set:
    """不参与 `refs.images/videos/audios` 按序编号的槽（接续源这类专用桶）。"""
    return set(APPS[app_id].get("dedicated") or [])


def primary_of(app_id: str) -> dict:
    return APPS[app_id]["primary"]


def has_prompt(app_id: str) -> bool:
    return "prompt" in params_of(app_id)


def main_kind(app_id: str) -> str:
    """目录声明的输入形态：image / video / audio（决定 refs 从哪个桶开始给）。"""
    return str(APP_BY_ID[app_id].get("tool") or APP_BY_ID[app_id].get("mode") or "")


# ------------------------------------------------------------------ refs

def refs_for(app_id: str, plan: dict, prefix: str = "t") -> dict:
    """按 `{桶: 数量}` 造一组假素材文件名。

    文件名带桶与序号（`t_image_1.png`），这样「第 i 个落第 i 槽」可以逐字符比对，
    而不是只能断言集合大小。
    """
    out: dict[str, list[str]] = {}
    for bucket, count in plan.items():
        kind = bucket.rstrip("s")
        if count <= 0:
            continue
        out[bucket] = [f"{prefix}_{kind}_{i + 1}{SUFFIX[kind]}" for i in range(count)]
    return out


def expected_files(app_id: str, refs: dict) -> dict:
    """把 refs 按契约顺序展开成 `{槽名: 期望文件名}`。

    专用桶（`dedicated`）不参与编号：它们由单独通道递值，混进编号会把
    后面的槽整体错一格（h3-anchor 的 `ref_video_1` 历史 bug 就是这个）。
    """
    want: dict[str, str] = {}
    for kind, bucket in BUCKET_OF.items():
        files = refs.get(bucket)
        if isinstance(files, int):
            raise TypeError(f"expected_files 要的是文件名列表，收到数量 {files}；先用 refs_for() 造")
        files = list(files or [])
        if not files:
            continue
        names = [n for n, s in slots_of(app_id).items()
                 if s.get("kind") == kind and n not in dedicated_of(app_id)]
        for name, filename in zip(names, files):
            want[name] = filename
    # 专用桶（`context_video`）：不参与编号，值由同名去掉类型后缀的桶单独递
    # （`context_video` → `refs["context"]`），和画布 `h3-anchor-source.js` 的通道一致。
    for name in dedicated_of(app_id):
        kind = str((slots_of(app_id).get(name) or {}).get("kind") or "")
        bucket = name[: -(len(kind) + 1)] if kind and name.endswith("_" + kind) else name
        value = refs.get(bucket)
        if isinstance(value, str) and value:
            want[name] = value
        elif isinstance(value, list) and value:
            want[name] = value[0]
    return want


def full_case(app_id: str, prefix: str = "t") -> tuple[dict, dict]:
    """把每个槽都填满：`(refs, values)`。

    专用桶按各自通道给：`context_video` 是槽时走 `refs["context"]`，
    是参数时走 `values["context_video"]`（h3-anchor 与 h3-lipsync-anchor 就是两种写法）。
    """
    plan: dict[str, int] = {}
    for name, slot in slots_of(app_id).items():
        if name in dedicated_of(app_id):
            continue
        bucket = BUCKET_OF[slot["kind"]]
        plan[bucket] = plan.get(bucket, 0) + 1
    refs = refs_for(app_id, plan, prefix=prefix)
    values: dict = {}
    if dedicated_of(app_id):
        refs["context"] = f"{prefix}_context_1{SUFFIX['video']}"
    if "context_video" in params_of(app_id):
        values["context_video"] = f"{prefix}_context_1{SUFFIX['video']}"
    return refs, values


def given_files(refs: dict, values: dict | None = None) -> set:
    """这次到底递了几个文件名（refs 的列表/单值 + values 里的素材参数）。"""
    out: set = set()
    for files in refs.values():
        if isinstance(files, str):
            out.add(files)
        else:
            out.update(str(x) for x in files)
    for value in (values or {}).values():
        if isinstance(value, str) and value.endswith(tuple(SUFFIX.values())):
            out.add(value)
    return out


# ------------------------------------------------------------------ 提交

def submit(app_id: str, refs: Optional[dict] = None, values: Optional[dict] = None,
           prompt: Optional[str] = None, params: Optional[dict] = None
           ) -> tuple[dict, dict, dict]:
    """走窄接口（`/api/gen/tasks` 的同一条归一化路径）组装工作流。

    返回 `(workflow, request, meta)`。`prompt` 只在契约真有提示词变量时才递 ——
    超分这类工具模板硬塞提示词会被明确拒掉（B26 要的正是这个行为）。
    """
    model = gen_catalog.model(app_id)
    if not model:
        raise AssertionError(f"目录里没有这个模型：{app_id}")
    body: dict[str, Any] = {"model_id": app_id, "params": dict(params or {}),
                            "vars": dict(values or {}), "refs": dict(refs or {})}
    if prompt is not None and has_prompt(app_id):
        body["prompt"] = prompt
    request = gen_api._local_request(model, body)
    wf, meta = workflows.build_workflow(request)
    return wf, request, meta


def expect_error(app_id: str, refs: Optional[dict] = None, values: Optional[dict] = None,
                 prompt: Optional[str] = None, params: Optional[dict] = None) -> str:
    """提交并返回错误详情；没有报错就判失败（返回空串表示「意外成功」）。"""
    try:
        submit(app_id, refs=refs, values=values, prompt=prompt, params=params)
    except Exception as exc:  # noqa: BLE001 - 错误路径要的就是任意异常
        detail = getattr(exc, "detail", None)
        if callable(detail):
            detail = detail()
        detail = detail or str(exc)
        return detail if isinstance(detail, str) else json.dumps(detail, ensure_ascii=False)
    return ""


# ------------------------------------------------------------------ 读回

def file_at(workflow: dict, node_id: str, field: str, depth: int = 8) -> Optional[str]:
    """读 `节点.输入` 处实际生效的素材文件名。

    值可能是三种：直接字符串（写进加载节点的控件）、`[节点, 槽]`（接在加载器后面）、
    `[节点, 槽]` 接在一个中转节点上（`GetVideoComponents` 这类）——都要追到有文件名的那个。
    """
    value = ((workflow.get(str(node_id)) or {}).get("inputs") or {}).get(field)
    for _ in range(depth):
        if isinstance(value, str):
            return value
        if not (isinstance(value, list) and value and str(value[0]) in workflow):
            return None
        body = workflow[str(value[0])]
        name = node_meta.filename_of(body)
        if name:
            return name
        # 中转节点（拆帧/解码）继续往上找第一条连线
        value = next((x for x in (body.get("inputs") or {}).values() if isinstance(x, list)), None)
        if value is None:
            return None
    return None


def slot_files(workflow: dict, app_id: str) -> dict:
    """`{槽名: 实际文件名}`，只含能读到文件名的槽（未提供的槽不出现）。"""
    out: dict[str, str] = {}
    for name, slot in slots_of(app_id).items():
        found = file_at(workflow, slot["node"], slot["input"])
        if found:
            out[name] = found
    return out


def param_files(workflow: dict, app_id: str) -> dict:
    """参数里落成素材文件名的那些（h3-anchor 的 `context_video` 就是这样）。"""
    out: dict[str, str] = {}
    for name, item in params_of(app_id).items():
        found = file_at(workflow, item["node"], item["input"])
        if found:
            out[name] = found
    return out


def media_files(workflow: dict) -> dict:
    """图里**所有**素材加载器的文件名：`{"节点号.字段": 文件名}`。

    用来断言「传了 N 个就恰好出现 N 个」，不受槽表约束——槽表漏了某个落点也能抓到。
    """
    out: dict[str, str] = {}
    for node_id, body in workflow.items():
        if not isinstance(body, dict):
            continue
        for field in node_meta.fields_of(str(body.get("class_type") or "")):
            value = (body.get("inputs") or {}).get(field)
            if isinstance(value, str) and value:
                out[f"{node_id}.{field}"] = value
    return out


def param_value(workflow: dict, app_id: str, name: str) -> Any:
    """读组装图里某个参数落点的值（支持经一条连线取值）。"""
    item = params_of(app_id).get(name)
    if not item:
        return None
    value = ((workflow.get(item["node"]) or {}).get("inputs") or {}).get(item["input"])
    if isinstance(value, list) and value and str(value[0]) in workflow:
        inner = workflow[str(value[0])]
        for field in ("value", "int", "float", "seed", "noise_seed", "number", "seconds"):
            if field in (inner.get("inputs") or {}):
                return inner["inputs"][field]
        return None
    return value
