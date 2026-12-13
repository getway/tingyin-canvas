# -*- coding: utf-8 -*-
"""前端重复实现审计：`api()` / `toast()` / `esc()` 与 `window.*` 全局只许减少。

为什么需要它
------------
前端是 104 个经典脚本（没有一个用 ES 模块），工具函数各抄一份：
`function api(` 28 处、`function toast(` 51 处、`function esc(` 47 处、`window.X =` 134 处。
改一次鉴权头、重试或错误提示要改 28 处，漏一处就是「这个页面报错没弹」。
彻底收敛要逐页迁移（风险高，静态契约测试多），但**止血**可以先做：
新增一处就红，修掉一处不红（基线按「不超过」比对）。

口径
----
  api / toast / esc   `function <名字>(` 的**实现**处数（函数体不是一行别名）
  api_aliases 等      函数体是 `return window.TingyinAPI.<出口>(...)` /
                      `return window.TingyinDOM.<出口>(...)` 的**别名**处数；
                      别名引用的出口必须在 static/js/lib/ 里存在，否则门禁报错
  api_files           自己实现了 api() 的文件名单（新文件再抄一份直接红）
  window              `window.<名字> =` 的赋值处数

用法
----
    python scripts/frontend_audit.py              # 打印现状
    python scripts/frontend_audit.py --json       # 机器可读
    python scripts/frontend_audit.py --check      # 门禁：比基线多就失败
    python scripts/frontend_audit.py --write-baseline
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
JS_DIR = ROOT / "static" / "js"
LIBS = {"TingyinAPI": JS_DIR / "lib" / "api.js", "TingyinDOM": JS_DIR / "lib" / "dom.js"}
BASELINE = ROOT / "scripts" / "frontend_baseline.json"
NAMES = ("api", "toast", "esc")
_HEAD = {name: re.compile(r"(?:async\s+)?function\s+%s\s*\([^)]*\)\s*\{" % name) for name in NAMES}
_ALIAS = re.compile(r"^return\s+window\.(TingyinAPI|TingyinDOM)\.([A-Za-z_$][\w$]*)\([^;]*\);\s*$")
_LIB_EXPORTS = re.compile(r"window\.(TingyinAPI|TingyinDOM)\s*=\s*\{([^}]*)\}")
_WINDOW = re.compile(r"window\.[A-Za-z_$][\w$]*\s*=")
_ESM = re.compile(r"^\s*(?:import\s+[^(]|export\s)", re.M)


def _body(text: str, match: re.Match) -> str:
    """函数体原文：从匹配到的 `{` 之后到配对的 `}`。"""
    start = match.end()
    depth, i = 1, start
    while i < len(text) and depth:
        if text[i] == "{":
            depth += 1
        elif text[i] == "}":
            depth -= 1
        i += 1
    return text[start:i - 1]


def lib_exports() -> dict[str, set[str]]:
    """`static/js/lib/*.js` 登记在 window.<名字> 上的出口。"""
    out: dict[str, set[str]] = {}
    for namespace, path in LIBS.items():
        names: set[str] = set()
        if path.is_file():
            hit = _LIB_EXPORTS.search(path.read_text(encoding="utf-8", errors="replace"))
            if hit and hit.group(1) == namespace:
                names = {part.split(":")[0].strip() for part in hit.group(2).split(",") if part.strip()}
        out[namespace] = names
    return out


def measure() -> dict:
    totals = {name: 0 for name in NAMES}
    totals["window"] = 0
    aliases = {name: 0 for name in NAMES}
    impl_files: dict[str, list[str]] = {name: [] for name in NAMES}
    bad_aliases: list[str] = []
    exports = lib_exports()
    esm_files = 0
    files = sorted(JS_DIR.glob("*.js"))
    for path in files:
        text = path.read_text(encoding="utf-8", errors="replace")
        for name in NAMES:
            for match in _HEAD[name].finditer(text):
                flat = re.sub(r"\s+", " ", _body(text, match).strip())
                alias = _ALIAS.match(flat)
                if not alias:
                    totals[name] += 1
                    if path.name not in impl_files[name]:
                        impl_files[name].append(path.name)
                    continue
                aliases[name] += 1
                namespace, export = alias.group(1), alias.group(2)
                if export not in exports.get(namespace, set()):
                    bad_aliases.append(f"{path.name} → {namespace}.{export}")
        totals["window"] += len(_WINDOW.findall(text))
        if _ESM.search(text):
            esm_files += 1
    return {"files": len(files), "esm_files": esm_files, "totals": totals,
            "aliases": aliases,
            "api_files": sorted(impl_files["api"]),
            "esc_files": sorted(impl_files["esc"]),
            "bad_aliases": bad_aliases,
            "lib_exports": {ns: sorted(names) for ns, names in exports.items()}}


def load_baseline() -> dict:
    try:
        data = json.loads(BASELINE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def compare(now: dict, base: dict) -> list[str]:
    problems: list[str] = []
    base_totals = base.get("totals") or {}
    for key, value in now["totals"].items():
        allowed = int(base_totals.get(key, 0) or 0)
        if value > allowed:
            problems.append(f"{key} 从 {allowed} 处涨到 {value} 处")
    known = set(base.get("api_files") or [])
    for name in now["api_files"]:
        if name not in known:
            problems.append(f"新文件 {name} 又抄了一份 function api(")
    for bad in now.get("bad_aliases") or []:
        problems.append(f"别名指向 static/js/lib/ 里没有的出口：{bad}")
    return problems


def report(now: dict) -> None:
    print("脚本 %d 个，其中用 ES 模块的 %d 个" % (now["files"], now["esm_files"]))
    for key, value in now["totals"].items():
        print("  %-7s 实现 %d 处" % (key, value))
    for name in NAMES:
        if now["aliases"][name]:
            print("  %-7s 别名 %d 处" % (name, now["aliases"][name]))
    for namespace, names in now["lib_exports"].items():
        print("  %s 出口：%s" % (namespace, " / ".join(names) or "（没有）"))


def write_baseline(now: dict) -> int:
    payload = {
        "note": "前端重复实现基线：只减不增。api_files 是「自己实现了一份 api()」的文件名单，"
                "新文件再抄直接红；一行别名（指向 static/js/lib/）不算实现。"
                "toast / esc / window 只看总数。",
        "files": now["files"],
        "totals": now["totals"],
        "aliases": now["aliases"],
        "api_files": now["api_files"],
    }
    BASELINE.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print("基线已写入 %s" % BASELINE.relative_to(ROOT))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="前端重复实现审计")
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
        print("\n前端重复实现比基线多（%d 项）：" % len(problems))
        for line in problems:
            print("    " + line)
        print("新页面请复用已有出口（`__h3.toast` / 站内弹层 / static/js/lib/），不要再抄一份；"
              "确实要新写就先把基线调小再改。")
        return 1
    print("\n前端重复实现没有变多（基线 %s）。" % BASELINE.relative_to(ROOT))
    return 0


if __name__ == "__main__":
    sys.exit(main())
