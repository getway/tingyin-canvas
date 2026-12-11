# -*- coding: utf-8 -*-
"""基线指纹：现算那两个「与完整版共用」的文件的 SHA-256 前缀。

为什么不把哈希写进文档
----------------------
写死过一次，然后没人更新：同一个 AGENTS.md 里同时躺着两个互相矛盾的哈希，
真实值又是第三个。数字一旦抄进文档就只剩两种结局——过期，或者误导。
需要比对时现算：

    python scripts/baseline_fingerprint.py           # 人看
    python scripts/baseline_fingerprint.py --json    # 脚本用

本文件只做一件事：把 SHA-256 前 16 位打出来。哪个文件被改过、改在哪，
看 AGENTS.md §7.1 的偏移清单（那里记的是「为什么改」，不是「改成什么」）。
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BASELINE = ("static/js/h3-canvas.js", "static/css/h3-canvas.css")


def fingerprint(rel: str) -> dict:
    path = ROOT / rel
    if not path.is_file():
        return {"path": rel, "sha256": "", "bytes": 0, "missing": True}
    data = path.read_bytes()
    return {"path": rel, "sha256": hashlib.sha256(data).hexdigest().upper()[:16],
            "bytes": len(data), "missing": False}


def main() -> int:
    parser = argparse.ArgumentParser(description="基线文件指纹")
    parser.add_argument("--json", action="store_true", help="机器可读")
    args = parser.parse_args()
    rows = [fingerprint(rel) for rel in BASELINE]
    if args.json:
        print(json.dumps(rows, ensure_ascii=False, indent=1))
        return 0
    for row in rows:
        if row["missing"]:
            print(f"{row['path']}\t缺失")
        else:
            print(f"{row['sha256']}\t{row['bytes']:>9} B\t{row['path']}")
    print("\n与完整版比对时用同一份脚本各跑一次；不要把这些数字抄进文档。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
