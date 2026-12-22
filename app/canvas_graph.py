# -*- coding: utf-8 -*-
"""画布图结构校验：环路 / 悬空引用 / 自连 / 重复连线 id。

以前整画布 PUT 与 import 不校验图结构，环路/悬空/自连/重复 id 全 200 落盘，
靠前端打开时清理兜底（2026-12-22 全功能测试 P1）。非法结构现在落盘前
直接拒绝并说清哪条连线有问题，旧文件读取不受影响（只拦写入路径）。
"""
from __future__ import annotations

from typing import Any


class GraphError(ValueError):
    """图结构非法：消息直接给用户看，指出具体连线/节点。"""


def validate(nodes: Any, connections: Any) -> None:
    """校验 nodes/connections 结构；合法静默返回，非法抛 GraphError。

    节点 id 缺失/重复不在这里拦（save_nodes 已按首次出现去重并记日志，
    老画布的容错口径不变）；这里只管连线指向与环路。
    """
    if connections is None:
        return
    if not isinstance(connections, list):
        raise GraphError("connections 必须是数组")
    ids = {str(n.get("id")) for n in (nodes or [])
           if isinstance(n, dict) and n.get("id") not in (None, "")}
    seen_conn: set[str] = set()
    edges: dict[str, list[str]] = {}
    for index, conn in enumerate(connections):
        if not isinstance(conn, dict):
            raise GraphError(f"第 {index + 1} 条连线不是对象")
        cid = str(conn.get("id") or "")
        if cid:
            if cid in seen_conn:
                raise GraphError(f"连线 id 重复：{cid}（第 {index + 1} 条），"
                                 "请给每条连线唯一的 id 再保存")
            seen_conn.add(cid)
        src, dst = conn.get("from"), conn.get("to")
        label = cid or f"第 {index + 1} 条"
        if src in (None, "") or dst in (None, ""):
            raise GraphError(f"连线 {label} 缺少 from / to")
        if str(src) == str(dst):
            raise GraphError(f"连线 {label} 连到了自己（{src}），不能自连")
        for end, name in ((src, "from"), (dst, "to")):
            if str(end) not in ids:
                raise GraphError(
                    f"连线 {label} 的 {name} 指向不存在的节点 {end}（悬空引用），"
                    "请先删掉这条连线或补上那个节点")
        edges.setdefault(str(src), []).append(str(dst))
    cycle = _find_cycle(edges)
    if cycle:
        raise GraphError("连线形成环路：" + " → ".join(cycle) +
                         "。生成依赖不能成环，请删掉其中一条连线再保存")


def _find_cycle(edges: dict[str, list[str]]) -> list[str]:
    """Kahn 拓扑剥离找环（迭代实现，大画布不爆递归栈）。

    返回环上的一条路径（首尾同名）供报错指认；无环返回 []。
    """
    indegree: dict[str, int] = {}
    for src, dsts in edges.items():
        indegree.setdefault(src, 0)
        for dst in dsts:
            indegree[dst] = indegree.get(dst, 0) + 1
    queue = [n for n, d in indegree.items() if d == 0]
    removed: set[str] = set()
    while queue:
        node = queue.pop()
        removed.add(node)
        for dst in edges.get(node) or []:
            indegree[dst] -= 1
            if indegree[dst] == 0:
                queue.append(dst)
    ring = [n for n in indegree if n not in removed]
    if not ring:
        return []
    # 在环内沿边走一圈拼出可读路径
    ring_set = set(ring)
    path = [ring[0]]
    seen = {ring[0]}
    while True:
        nxt = next((d for d in edges.get(path[-1]) or [] if d in ring_set), None)
        if nxt is None:
            return path
        path.append(nxt)
        if nxt in seen:
            return path[path.index(nxt):]
        seen.add(nxt)
