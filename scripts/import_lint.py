# -*- coding: utf-8 -*-
"""导入结构门禁：顶层导入不许成环，延迟导入不许把模块连成环。

为什么需要它
------------
`app/` 里模块之间的调用关系有两层：
  · **顶层导入**（import 写在模块顶部）—— 导入期就发生，顺序敏感，成环会出「半初始化模块」；
  · **延迟导入**（import 写在函数体里）—— 运行期才发生，写它通常是为了绕开一个环，
    代价是这条依赖在静态分析里看不见。

2026-12-11 实测：顶层导入图无环；但有 6 条延迟边把 40 个模块连成了一个逻辑环
（谁都能在运行期叫到谁）。这种环不会让服务起不来，却让「改一个契约要碰几个文件」
没有答案 —— 所以把它做成门禁：环不许新增，藏在环里的延迟导入只许减少。

口径（故意比「import 语句」更准）
--------------------------------
  · `from . import X` 在子模块里解析到**子模块** `pkg.X`（存在同名文件），
    不算对父包 `__init__` 的依赖 —— 导入子模块本来就要先跑 `__init__`，那是 Python 的
    机制，不是模块之间的环。只有 `from . import NAME`（NAME 不是子模块，即从父包命名空间
    取名字）才算一条指向父包的边，那种才是真的「半初始化」风险。
  · 只看 `app/` 内部的模块；标准库与第三方包不参与。

四条规则
--------
  top_cycles     顶层导入图的环（组数），必须为 0
  cycle_edges    「加上就成环」的延迟边（a→b 且顶层图里 b 能到 a），按 from→to 记
  max_scc        顶层 + 延迟合起来，最大强连通分量的模块数
  scc_groups     逻辑环的组数（两个模块互相延迟导入也会成环，组数会涨）
  hidden_in_scc  两端都在同一个环里的延迟边条数（环内部的隐藏依赖）
  backward_count 环内「逆着顶层拓扑序」的延迟边条数：把环彻底切开要处理的就是这些，
                 每拆一条减一；拆完这一项归零，逻辑环也就没了

用法
----
    python scripts/import_lint.py               # 打印现状
    python scripts/import_lint.py --json        # 机器可读
    python scripts/import_lint.py --check       # 门禁：比基线多就失败
    python scripts/import_lint.py --write-baseline   # 确认无误后重写基线（只减不增）
"""
from __future__ import annotations

import argparse
import ast
import json
import sys
from pathlib import Path
from typing import Iterable

ROOT = Path(__file__).resolve().parent.parent
APP = ROOT / "app"
BASELINE = ROOT / "scripts" / "import_baseline.json"
SKIP_PARTS = ("__pycache__",)


# ------------------------------------------------------------------ 建模

def module_name(path: Path) -> str:
    parts = list(path.relative_to(APP).with_suffix("").parts)
    if parts and parts[-1] == "__init__":
        parts = parts[:-1]
    return ".".join(["app"] + parts)


def scan_modules() -> dict[str, Path]:
    out: dict[str, Path] = {}
    for path in sorted(APP.rglob("*.py")):
        if any(part in SKIP_PARTS for part in path.parts):
            continue
        out[module_name(path)] = path
    return out


def _targets(node: ast.AST, package: list[str], mods: dict[str, Path]) -> list[str]:
    """一条 import 语句解析成「依赖了哪些 app 内模块」。

    - `from .mod import name` / `from app.x import name` → 依赖 `mod` 这一个模块；
    - `from . import X` → X 是子模块就依赖子模块；X 不是子模块（从父包命名空间取名字）
      才依赖父包 —— 后者是「父包还没初始化完」的真正风险。
    """
    if isinstance(node, ast.ImportFrom):
        if node.level == 0:
            base = node.module.split(".") if node.module else []
        else:
            up = node.level - 1
            base = package[:len(package) - up] if up else list(package)
            if node.module:
                base = base + node.module.split(".")
        if not base:
            return []
        pkg = ".".join(base)
        if node.module is not None:                 # from .mod import name
            return [pkg] if pkg in mods else []
        out: list[str] = []                         # from . import X, Y
        for alias in node.names:
            child = f"{pkg}.{alias.name}"
            out.append(child if child in mods else pkg)
        return [name for name in dict.fromkeys(out) if name in mods]
    if isinstance(node, ast.Import):
        return [alias.name for alias in node.names if alias.name in mods]
    return []


def _walk_module(body: Iterable[ast.AST], package: list[str], mods: dict[str, Path],
                 top: set[str], deferred: list[tuple[int, str, str]]) -> None:
    """模块顶层：import 记成顶层边；进到函数 / 类里才记成延迟导入。

    顶层的 `if / try / with` 里的 import 仍然是**导入期**执行（条件导入），算顶层边。
    """
    for node in body:
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            top.update(_targets(node, package, mods))
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            _walk_body(node.body, package, mods, deferred)
        elif isinstance(node, (ast.If, ast.Try, ast.With, ast.For, ast.While)):
            _walk_module(node.body, package, mods, top, deferred)
            _walk_module(getattr(node, "orelse", []), package, mods, top, deferred)
            _walk_module(getattr(node, "finalbody", []), package, mods, top, deferred)
            for handler in getattr(node, "handlers", []):
                _walk_module(handler.body, package, mods, top, deferred)


def _walk_body(body: Iterable[ast.AST], package: list[str], mods: dict[str, Path],
               found: list[tuple[int, str, str]]) -> None:
    """函数 / 类体里的 import（嵌套函数各算一次，不重复）。"""
    for node in body:
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            for target in _targets(node, package, mods):
                found.append((node.lineno, target, ast.unparse(node)))
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            _walk_body(node.body, package, mods, found)
        elif isinstance(node, (ast.If, ast.Try, ast.With, ast.For, ast.While)):
            _walk_body(node.body, package, mods, found)
            _walk_body(getattr(node, "orelse", []), package, mods, found)
            _walk_body(getattr(node, "finalbody", []), package, mods, found)
            for handler in getattr(node, "handlers", []):
                _walk_body(handler.body, package, mods, found)


def build_graphs(mods: dict[str, Path]) -> tuple[dict[str, set[str]], dict[str, list[dict]]]:
    top: dict[str, set[str]] = {name: set() for name in mods}
    deferred: dict[str, list[dict]] = {name: [] for name in mods}
    for name, path in mods.items():
        try:
            tree = ast.parse(path.read_text(encoding="utf-8", errors="replace"))
        except SyntaxError as exc:                      # 语法错的模块也要报出来
            print(f"[import_lint] 语法错误，按无导入处理：{path}（{exc}）", file=sys.stderr)
            continue
        package = name.split(".") if path.name == "__init__.py" else name.split(".")[:-1]
        found: list[tuple[int, str, str]] = []
        _walk_module(tree.body, package, mods, top[name], found)
        for lineno, target, source in found:
            if target == name:
                continue
            deferred[name].append({"to": target, "line": lineno, "source": source})
    return top, deferred


# ------------------------------------------------------------------ 图算法

def sccs(graph: dict[str, set[str]]) -> list[set[str]]:
    """Tarjan：非平凡强连通分量（成员 ≥ 2）。"""
    index: dict[str, int] = {}
    low: dict[str, int] = {}
    on_stack: dict[str, bool] = {}
    stack: list[str] = []
    result: list[set[str]] = []
    counter = [0]

    def visit(node: str) -> None:
        index[node] = low[node] = counter[0]
        counter[0] += 1
        stack.append(node)
        on_stack[node] = True
        for nxt in sorted(graph.get(node, ())):
            if nxt not in index:
                visit(nxt)
                low[node] = min(low[node], low[nxt])
            elif on_stack.get(nxt):
                low[node] = min(low[node], index[nxt])
        if low[node] == index[node]:
            comp: set[str] = set()
            while True:
                item = stack.pop()
                on_stack[item] = False
                comp.add(item)
                if item == node:
                    break
            if len(comp) > 1:
                result.append(comp)

    for name in sorted(graph):
        if name not in index:
            visit(name)
    return result


def reachable(src: str, graph: dict[str, set[str]]) -> set[str]:
    seen: set[str] = set()
    stack = [src]
    while stack:
        node = stack.pop()
        for nxt in graph.get(node, ()):
            if nxt not in seen:
                seen.add(nxt)
                stack.append(nxt)
    return seen


def topo_order(top: dict[str, set[str]], comp: set[str]) -> dict[str, int]:
    """顶层图在某个分量内的拓扑序（字典序最小的那个，结果稳定）。"""
    indeg = {name: 0 for name in comp}
    for name in comp:
        for target in top.get(name, ()):
            if target in comp:
                indeg[target] += 1
    queue = sorted(name for name in comp if indeg[name] == 0)
    order: dict[str, int] = {}
    while queue:
        name = queue.pop(0)
        order[name] = len(order)
        for target in sorted(top.get(name, ())):
            if target in comp:
                indeg[target] -= 1
                if indeg[target] == 0:
                    queue.append(target)
                    queue.sort()
    for name in comp:                      # 顶层图是 DAG，不该有剩下的；有就排在最后
        order.setdefault(name, len(order))
    return order


def backward_edges(top: dict[str, set[str]], deferred: dict[str, list[dict]],
                   comps: list[set[str]]) -> list[dict]:
    """环内「逆着顶层拓扑序」的延迟边 —— 把环彻底切开要处理的就是这些。

    顶层图无环，所以每个分量内有一个确定的拓扑序；延迟边如果从靠后的模块指向靠前的，
    它就在制造环。拆掉一条，这个数减一；门禁按「只减不增」盯它。
    """
    rows: list[dict] = []
    for comp in comps:
        order = topo_order(top, comp)
        for name in sorted(comp):
            for row in deferred.get(name, ()):
                target = row["to"]
                if target in comp and order[name] > order[target]:
                    rows.append({"from": name, "to": target, "line": row["line"],
                                 "source": row["source"]})
    return rows


# ------------------------------------------------------------------ 现状

def measure() -> dict:
    mods = scan_modules()
    top, deferred = build_graphs(mods)
    combined = {name: set(edges) | {row["to"] for row in deferred[name]}
                for name, edges in top.items()}

    top_cycles = [sorted(comp) for comp in sccs(top)]
    comps = sccs(combined)
    owner: dict[str, int] = {}
    for idx, comp in enumerate(comps):
        for name in comp:
            owner[name] = idx

    cycle_edges: list[dict] = []
    hidden = 0
    for name in sorted(deferred):
        for row in deferred[name]:
            target = row["to"]
            if name in reachable(target, top):
                cycle_edges.append({"from": name, "to": target, "line": row["line"],
                                    "source": row["source"]})
            if owner.get(name) is not None and owner.get(name) == owner.get(target):
                hidden += 1
    backward = backward_edges(top, deferred, comps)
    return {
        "modules": len(mods),
        "top_edges": sum(len(v) for v in top.values()),
        "deferred_total": sum(len(v) for v in deferred.values()),
        "top_cycles": top_cycles,
        "cycle_edges": cycle_edges,
        "max_scc": max((len(comp) for comp in comps), default=0),
        "scc_groups": len(comps),
        "sccs": [sorted(comp) for comp in sorted(comps, key=len, reverse=True)],
        "hidden_in_scc": hidden,
        "backward_edges": backward,
        "backward_count": len(backward),
    }


def load_baseline() -> dict:
    try:
        data = json.loads(BASELINE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _edge_keys(rows: list[dict]) -> set[tuple[str, str]]:
    return {(row["from"], row["to"]) for row in rows}


def compare(now: dict, base: dict) -> list[str]:
    """返回「比基线多出来的东西」，空列表表示通过。"""
    problems: list[str] = []
    allowed_cycles = {tuple(sorted(group)) for group in base.get("top_cycles", [])}
    for group in now["top_cycles"]:
        if tuple(sorted(group)) not in allowed_cycles:
            problems.append("顶层导入成环（导入期就会半初始化）：" + " → ".join(group))
    allowed_edges = _edge_keys(base.get("cycle_edges", []))
    for row in now["cycle_edges"]:
        if (row["from"], row["to"]) not in allowed_edges:
            problems.append("新增撑环的延迟导入：%s → %s（%s:%d）"
                            % (row["from"], row["to"], row["from"].replace(".", "/"), row["line"]))
    if now["max_scc"] > int(base.get("max_scc", 0) or 0):
        problems.append("最大逻辑环从 %s 个模块涨到 %d 个" % (base.get("max_scc", 0), now["max_scc"]))
    if now["scc_groups"] > int(base.get("scc_groups", 0) or 0):
        problems.append("逻辑环从 %s 组涨到 %d 组（两个模块互相延迟导入也会成环）"
                        % (base.get("scc_groups", 0), now["scc_groups"]))
    if now["hidden_in_scc"] > int(base.get("hidden_in_scc", 0) or 0):
        problems.append("环内隐藏依赖从 %s 条涨到 %d 条"
                        % (base.get("hidden_in_scc", 0), now["hidden_in_scc"]))
    if now["backward_count"] > int(base.get("backward_count", 0) or 0):
        problems.append("逆序延迟边从 %s 条涨到 %d 条（把环切开要处理的就是这些）"
                        % (base.get("backward_count", 0), now["backward_count"]))
    return problems


def report(now: dict) -> None:
    print("模块 %d 个，顶层导入边 %d 条，延迟导入 %d 条"
          % (now["modules"], now["top_edges"], now["deferred_total"]))
    print("顶层导入环：%d 组" % len(now["top_cycles"]))
    for group in now["top_cycles"]:
        print("    " + " ↔ ".join(group))
    print("撑环的延迟边：%d 条" % len(now["cycle_edges"]))
    for row in now["cycle_edges"]:
        print("    %s → %s（%s:%d）  %s"
              % (row["from"], row["to"], row["from"].replace(".", "/"), row["line"], row["source"]))
    print("逻辑环（顶层 + 延迟）：%d 组，最大 %d 个模块" % (len(now["sccs"]), now["max_scc"]))
    for comp in now["sccs"][:5]:
        print("    %d 个：%s%s" % (len(comp), ", ".join(comp[:8]), " …" if len(comp) > 8 else ""))
    print("环内隐藏依赖：%d 条" % now["hidden_in_scc"])
    print("逆序延迟边（切环要处理的）：%d 条" % now["backward_count"])
    for row in now["backward_edges"]:
        print("    %s → %s（%s:%d）  %s"
              % (row["from"], row["to"], row["from"].replace(".", "/"), row["line"], row["source"]))


def write_baseline(now: dict) -> int:
    old = load_baseline()
    payload = {
        "note": "导入结构基线：只减不增。cycle_edges 记的是「已知且暂不拆」的延迟边，"
                "每留一条都要在 AGENTS §21 写清原因；其余数字是上限。",
        "top_cycles": now["top_cycles"],
        "cycle_edges": [{"from": row["from"], "to": row["to"]} for row in now["cycle_edges"]],
        "max_scc": now["max_scc"],
        "scc_groups": now["scc_groups"],
        "hidden_in_scc": now["hidden_in_scc"],
        "backward_count": now["backward_count"],
    }
    grew = compare(now, old) if old else []
    BASELINE.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print("基线已写入 %s" % BASELINE.relative_to(ROOT))
    if grew:
        print("注意：这次是**放宽**基线，确认是有意为之：")
        for line in grew:
            print("    " + line)
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="导入结构门禁")
    parser.add_argument("--json", action="store_true", help="输出 JSON")
    parser.add_argument("--check", action="store_true", help="门禁模式：比基线多就失败")
    parser.add_argument("--write-baseline", action="store_true", help="重写基线")
    args = parser.parse_args()

    now = measure()
    if args.write_baseline:
        return write_baseline(now)
    if args.json:
        print(json.dumps(now, ensure_ascii=False, indent=2))
        return 0
    report(now)
    if not args.check:
        return 0
    problems = compare(now, load_baseline())
    if problems:
        print("\n导入结构比基线差（%d 项）：" % len(problems))
        for line in problems:
            print("    " + line)
        print("拆法：把这条边需要的公共部分下沉到不依赖任何人的叶子模块，"
              "或者改成由调用方注入（见 scripts/import_lint.py 文件头）。")
        return 1
    print("\n导入结构没有变差（基线 %s）。" % BASELINE.relative_to(ROOT))
    return 0


if __name__ == "__main__":
    sys.exit(main())
