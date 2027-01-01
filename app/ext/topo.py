# -*- coding: utf-8 -*-
"""扩展间依赖（`requires`）的 DAG 拓扑排序与循环/缺失校验。"""
from __future__ import annotations

from typing import Any

from .manifest import parse_version


def _check_prereqs(manifests: dict[str, dict[str, Any]]) -> tuple[dict[str, list[str]], dict[str, str]]:
    """校验前置扩展是否存在与版本达标，并向下游传播前置失败。"""
    failed: dict[str, str] = {}
    deps_map: dict[str, list[str]] = {}
    for ext_id, mf in manifests.items():
        dep_ids: list[str] = []
        for req in mf.get("requires") or []:
            rid = str(req.get("id") or "").strip()
            min_v = str(req.get("min_version") or "").strip()
            if rid == ext_id:
                failed[ext_id] = f"扩展 {ext_id} 不能依赖自身"
                break
            target = manifests.get(rid)
            if target is None:
                failed[ext_id] = f"缺少前置扩展：{rid}" + (f">={min_v}" if min_v else "")
                break
            if min_v and parse_version(target.get("version") or "") < parse_version(min_v):
                failed[ext_id] = (
                    f"前置扩展 {rid} 版本过低（需要 >={min_v}，当前 {target.get('version')}）"
                )
                break
            dep_ids.append(rid)
        deps_map[ext_id] = dep_ids

    changed = True
    while changed:
        changed = False
        for ext_id, dep_ids in deps_map.items():
            if ext_id in failed:
                continue
            for rid in dep_ids:
                if rid in failed:
                    failed[ext_id] = f"前置扩展 {rid} 不可用：{failed[rid]}"
                    changed = True
                    break
    return deps_map, failed


def resolve_order(manifests: dict[str, dict[str, Any]]) -> tuple[list[str], dict[str, str]]:
    """按 `requires` 拓扑排序：先加载被依赖的扩展，返回 `(有序列表, 阻塞原因表)`。"""
    deps_map, failed = _check_prereqs(manifests)
    order: list[str] = []
    state: dict[str, int] = {}  # 0=unvisited, 1=visiting, 2=done

    def _visit(nid: str, stack: list[str]) -> bool:
        st = state.get(nid, 0)
        if st == 2:
            return True
        if st == 1:
            cycle = " -> ".join(stack[stack.index(nid):] + [nid])
            failed[nid] = f"检测到循环依赖：{cycle}"
            return False
        if nid in failed:
            return False
        state[nid] = 1
        for dep in deps_map.get(nid, []):
            if not _visit(dep, stack + [nid]):
                if nid not in failed:
                    failed[nid] = failed.get(dep) or f"前置扩展 {dep} 存在循环依赖"
                state[nid] = 2
                return False
        state[nid] = 2
        order.append(nid)
        return True

    for ext_id in sorted(manifests):
        if ext_id not in failed and state.get(ext_id, 0) == 0:
            _visit(ext_id, [])
    return order, failed
