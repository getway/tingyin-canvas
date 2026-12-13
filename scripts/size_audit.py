# -*- coding: utf-8 -*-
"""体量审计：新增模块 ≤ 400 行、单函数 ≤ 60 行（AGENTS R11），存量只许变短。

为什么需要它
------------
R11 一直只是纸面规矩：`app/` 里现在有 63 个模块超过 400 行、96 个函数超过 60 行
（`h3_lint.check` 一个函数 835 行）。存量拆不动可以慢慢来，但**不能再长**：
新写的模块与函数按规矩来，存量的只许变短、不许变长。

口径
----
  modules    `app/**/*.py` 的行数；基线记「文件 → 行数」，新文件超 400 即红
  functions  函数 / 方法的净行数（`end_lineno - lineno`）；基线按「模块:限定名」记，
             同一个名字出现多次时加 `#序号`

用法
----
    python scripts/size_audit.py              # 打印现状
    python scripts/size_audit.py --json       # 机器可读
    python scripts/size_audit.py --check      # 门禁：新超标 / 存量变长即失败
    python scripts/size_audit.py --write-baseline
"""
from __future__ import annotations

import argparse
import ast
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
APP = ROOT / "app"
BASELINE = ROOT / "scripts" / "size_baseline.json"
MAX_MODULE_LINES = 400
MAX_FUNCTION_LINES = 60
SKIP_PARTS = ("__pycache__",)


def _functions(tree: ast.AST, prefix: str = "") -> list[tuple[str, int]]:
    """[(限定名, 净行数)]，类里的方法带类名。"""
    out: list[tuple[str, int]] = []
    for node in getattr(tree, "body", []):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            out.append((prefix + node.name, (node.end_lineno or node.lineno) - node.lineno))
        elif isinstance(node, ast.ClassDef):
            out.extend(_functions(node, prefix + node.name + "."))
    return out


def measure() -> dict:
    modules: dict[str, int] = {}
    functions: dict[str, int] = {}
    seen: dict[str, int] = {}
    for path in sorted(APP.rglob("*.py")):
        if any(part in SKIP_PARTS for part in path.parts):
            continue
        rel = path.relative_to(ROOT).as_posix()
        source = path.read_text(encoding="utf-8", errors="replace")
        lines = len(source.splitlines())
        if lines > MAX_MODULE_LINES:
            modules[rel] = lines
        try:
            tree = ast.parse(source)
        except SyntaxError:
            continue
        for name, size in _functions(tree):
            if size <= MAX_FUNCTION_LINES:
                continue
            key = f"{rel}:{name}"
            seen[key] = seen.get(key, 0) + 1
            if seen[key] > 1:
                key = f"{key}#{seen[key]}"
            functions[key] = size
    return {"modules": modules, "functions": functions}


def load_baseline() -> dict:
    try:
        data = json.loads(BASELINE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def compare(now: dict, base: dict) -> list[str]:
    problems: list[str] = []
    base_modules = base.get("modules") or {}
    for rel, lines in sorted(now["modules"].items()):
        allowed = int(base_modules.get(rel, 0) or 0)
        if allowed == 0:
            problems.append(f"新模块 {rel} 有 {lines} 行（上限 {MAX_MODULE_LINES}）")
        elif lines > allowed:
            problems.append(f"{rel} 从 {allowed} 行涨到 {lines} 行")
    base_functions = base.get("functions") or {}
    for key, size in sorted(now["functions"].items()):
        allowed = int(base_functions.get(key, 0) or 0)
        if allowed == 0:
            problems.append(f"新函数 {key} 有 {size} 行（上限 {MAX_FUNCTION_LINES}）")
        elif size > allowed:
            problems.append(f"{key} 从 {allowed} 行涨到 {size} 行")
    return problems


def report(now: dict) -> None:
    print("超过 %d 行的模块：%d 个" % (MAX_MODULE_LINES, len(now["modules"])))
    for rel, lines in sorted(now["modules"].items(), key=lambda kv: -kv[1])[:10]:
        print("    %5d  %s" % (lines, rel))
    print("超过 %d 行的函数：%d 个" % (MAX_FUNCTION_LINES, len(now["functions"])))
    for key, size in sorted(now["functions"].items(), key=lambda kv: -kv[1])[:10]:
        print("    %5d  %s" % (size, key))


def write_baseline(now: dict) -> int:
    payload = {
        "note": "体量基线：只减不增。新模块 / 新函数按 R11（≤400 行 / ≤60 行）判，"
                "这里记的是存量超标项，拆短一项就把它调小；搬家的函数（如 workflow_request.request_of）"
                "按原样记，不是新写的。",
        "modules": now["modules"],
        "functions": now["functions"],
    }
    BASELINE.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print("基线已写入 %s" % BASELINE.relative_to(ROOT))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="模块 / 函数体量审计")
    parser.add_argument("--json", action="store_true", help="输出 JSON")
    parser.add_argument("--check", action="store_true", help="门禁模式：新增超标 / 存量变长即失败")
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
        print("\n体量比基线差（%d 项）：" % len(problems))
        for line in problems:
            print("    " + line)
        print("新代码按 R11 来（模块 ≤ %d 行、函数 ≤ %d 行）；存量的先拆短再改。"
              % (MAX_MODULE_LINES, MAX_FUNCTION_LINES))
        return 1
    print("\n体量没有变差（基线 %s）。" % BASELINE.relative_to(ROOT))
    return 0


if __name__ == "__main__":
    sys.exit(main())
