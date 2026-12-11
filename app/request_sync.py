# -*- coding: utf-8 -*-
"""目录行的 request 校准：契约是唯一真相，落盘的那份只是快照。

导入时 `workflow_import.request_of()` 按**当时的代码**把契约翻成 request 落点。
代码升级（参数别名补全、多槽不再压成单槽）不会回头改已经落盘的条目，于是老条目
永远缺落点：应用页能改的参数，画布上连胶囊都不出现；首尾帧模板挂第二张图直接被
`too_many_refs` 挡住（声明 2 张、落点只有 1 个）。

这里在目录构建时按契约重算一次，规则是**只补不覆盖**：

  - `params`：重算有、现存没有的键补上；现存的一律优先（用户/清单显式写过的不动）；
  - `refs`：重算的容量更大（槽位更多、上限更高）时换成重算的 `slot`/`slots`/`max`，
    现存独有的 `drive`/`via`/`direct` 保留 —— 那是模板事实，不是契约能推导出来的；
  - `clear_refs`：两边并集。

内置条目跳过：它的 request 由 `workflow_builtin._request_from_contract()` 每次按
契约现算，同一份契约不需要再校一遍。
"""
from __future__ import annotations

from typing import Any

_CACHE: dict[str, tuple[tuple[int, ...], dict]] = {}


def _stamp(paths) -> tuple[int, ...]:
    out = []
    for path in paths:
        try:
            st = path.stat()
            out.extend((st.st_mtime_ns, st.st_size))
        except OSError:
            out.extend((0, 0))
    return tuple(out)


def _capacity(spec: Any) -> int:
    """一个 refs 桶能放几份素材：逐条落点的条数优先，其次上限。"""
    if not isinstance(spec, dict):
        return 0
    slots = spec.get("slots") if isinstance(spec.get("slots"), list) else []
    return max(len(slots), int(spec.get("max") or 0))


def _fresh(workflow: str, contract: str) -> dict:
    """按契约重算 request；算不出来返回空字典（坏契约不该让目录 500）。"""
    from . import config, workflow_import, workflow_spec, workflows

    wf_path = config.WORKFLOW_DIR / workflow
    cfg_path = config.WORKFLOW_DIR / contract
    key = workflow
    stamp = _stamp((wf_path, cfg_path))
    cached = _CACHE.get(key)
    if cached and cached[0] == stamp:
        return cached[1]
    try:
        spec = workflow_spec.load(workflow)
        data = workflows.load(workflow)
        req = workflow_import.request_of(spec.get("raw") or {}, data)
    except Exception:  # noqa: BLE001 - 契约/模板坏了按「不用校准」处理
        return {}
    out = {k: v for k, v in req.items() if k != "type"}
    _CACHE[key] = (stamp, out)
    return out


def _merge_refs(old: dict, new: dict) -> dict:
    """逐桶合并：容量以更全的那份为准，模板事实（drive/via/direct）两边都留。"""
    out = dict(old or {})
    for bucket, spec in (new or {}).items():
        if not isinstance(spec, dict):
            continue
        cur = out.get(bucket) if isinstance(out.get(bucket), dict) else {}
        if _capacity(spec) <= _capacity(cur):
            # 容量没变大：只补现存缺的键（loader / via 这类声明可能后来才推导出来）
            out[bucket] = {**spec, **cur}
            continue
        merged = {**cur, **spec}
        for key in ("drive", "via", "direct"):
            if key in cur and key not in spec:
                merged[key] = cur[key]
        out[bucket] = merged
    return out


def sync(row: dict) -> dict:
    """原地补齐一条目录行的 request。返回同一条（方便链式调用）。"""
    if not isinstance(row, dict):
        return row
    if str(row.get("source_kind") or "") == "builtin":
        return row
    workflow = str(row.get("workflow") or "").strip()
    contract = str(row.get("contract") or "").strip()
    if not workflow or not contract:
        return row
    fresh = _fresh(workflow, contract)
    if not fresh:
        return row
    old = row.get("request") if isinstance(row.get("request"), dict) else {}
    old_params = old.get("params") if isinstance(old.get("params"), dict) else {}
    old_refs = old.get("refs") if isinstance(old.get("refs"), dict) else {}
    params = {**(fresh.get("params") or {}), **old_params}
    refs = _merge_refs(old_refs, fresh.get("refs") or {})
    if not params and not refs:
        return row
    request: dict = {k: v for k, v in old.items() if k not in ("params", "refs", "clear_refs")}
    for key, value in fresh.items():
        if key not in ("params", "refs", "clear_refs") and key not in request:
            request[key] = value
    if params:
        request["params"] = params
    if refs:
        request["refs"] = refs
        request["clear_refs"] = sorted({*(old.get("clear_refs") or []),
                                       *(fresh.get("clear_refs") or []),
                                       *refs})
    row["request"] = request
    return row


def invalidate() -> None:
    _CACHE.clear()
