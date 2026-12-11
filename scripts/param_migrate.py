# -*- coding: utf-8 -*-
"""把 `data/providers.json` 里存量的上游字段名改成标准名（连请求体引用一起改）。

背景：插件包现在装不进来 `ratio` / `seconds` / `n` 这种上游字段名（`param_std.LEGACY`），
但**已经登记的连接**是当年照各家文档抄的，`params.ratio` 配着 `{{params.ratio}}`。
只把控件键改个名，渲染时那个字段就会因为「取不到值」被整段省略——界面上填了比例，
发出去的请求里却没有。所以改名必须成对，实现只有一处：`param_std.align()`。

写盘口径与 `param_repair.py` 一致：只改名、不动值，先备份再原子写回。

用法：
    python scripts/param_migrate.py             # 只报要改什么
    python scripts/param_migrate.py --apply     # 写回（先备份 data/providers.json）
"""
from __future__ import annotations

import argparse
import json
import re
import shutil
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app import param_std  # noqa: E402

PROVIDERS = ROOT / "data" / "providers.json"
REF = re.compile(r"\{\{\s*params\.([A-Za-z0-9_]+)\s*\}\}")


def refs_in(node, acc=None) -> set[str]:
    acc = set() if acc is None else acc
    if isinstance(node, str):
        acc.update(REF.findall(node))
    elif isinstance(node, dict):
        for value in node.values():
            refs_in(value, acc)
    elif isinstance(node, list):
        for value in node:
            refs_in(value, acc)
    return acc


def derived_of(params: dict) -> set[str]:
    """可以由引擎派生、不必声明的键（与 `param_audit` 同一口径）。

    `resolution.send = "tier"` 时 `native_values()` 会从选中那一档补出比例。
    """
    res = params.get("resolution") or {}
    if isinstance(res, dict) and str(res.get("send") or "").lower() == "tier" \
            and res.get("options"):
        return {"ratio", "aspect_ratio"}
    return set()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true")
    args = ap.parse_args()

    data = json.loads(PROVIDERS.read_text(encoding="utf-8"))
    rows = []
    failed = []
    for model in data.get("models") or []:
        params, protocol, mapping = param_std.align(model.get("params") or {},
                                                    model.get("protocol") or {})
        if not mapping:
            continue
        # 改完必须仍然「每个引用都有声明」：留下空引用等于把请求改坏，
        # 这种行宁可不改，让用户回接入页重存一次。
        orphans = sorted(refs_in(protocol) - set(params) - derived_of(params))
        if orphans:
            failed.append((model.get("id"), orphans))
            continue
        rows.append({"id": model.get("id"), "mapping": mapping})
        if args.apply:
            model["params"], model["protocol"] = params, protocol

    for row in rows:
        print("%-46s %s" % (row["id"], "  ".join("%s→%s" % (k, v)
                                                for k, v in row["mapping"].items())))
    print("\n待改名 %d 条%s" % (len(rows), "" if args.apply else "（dry-run，加 --apply 写回）"))
    if failed:
        print("\n跳过 %d 条（改完会留下空引用，先回「模型接入」重存）：" % len(failed))
        for mid, orphans in failed:
            print("  %-44s %s" % (mid, ", ".join(orphans)))
    if args.apply and rows:
        stamp = time.strftime("%Y%m%d-%H%M%S")
        backup = PROVIDERS.parent / ("_backup-providers-%s.json" % stamp)
        shutil.copy2(PROVIDERS, backup)
        tmp = PROVIDERS.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(PROVIDERS)
        print("已写回，备份：%s" % backup.name)
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
