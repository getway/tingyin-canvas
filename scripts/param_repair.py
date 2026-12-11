# -*- coding: utf-8 -*-
"""把「插件按文档声明过、采纳时却丢了」的参数补回 `data/providers.json`。

背景：模型接入的「从目录采纳」那条路只写了 `starter_contract()` 的通用声明
（`resolution: {type:"text", hint:"如 1k / 2k"}`），厂商插件里按文档核对过的
档位表（`manifest.models[].params`）没带过来。结果同一个型号：插件包说 15 档可选，
应用页/画布上却是一个空输入框、占位符「按模板默认」（2026-12-10 用户截图）。

口径（只补、不覆盖用户数据）：
  - 以 `data/plugins/official.*/manifest.json` 的 `models[].params` 为权威；
  - 当前声明是 `text`（含缺省）、插件声明是 `select` 且带 options → 用插件的；
  - 当前已是 `select` 且有自己的 options（用户复验过、删过假档）→ 一律不动；
  - 其它键（prompt / output_format 这类插件没声明的）原样保留。

用法：
    python scripts/param_repair.py             # 只报差异
    python scripts/param_repair.py --apply     # 写回（先备份 data/providers.json）
"""
from __future__ import annotations

import argparse
import copy
import glob
import json
import shutil
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PROVIDERS = ROOT / "data" / "providers.json"
PLUGINS = ROOT / "data" / "plugins"


def preset_params() -> dict[str, dict]:
    out: dict[str, dict] = {}
    for path in glob.glob(str(PLUGINS / "official.*" / "manifest.json")):
        man = json.loads(Path(path).read_text(encoding="utf-8"))
        for entry in man.get("models") or []:
            if entry.get("id") and entry.get("params"):
                out[str(entry["id"])] = entry["params"]
    return out


def _has_options(decl: dict) -> bool:
    return isinstance(decl, dict) and isinstance(decl.get("options"), list) and bool(decl.get("options"))


def plan_row(model: dict, preset: dict) -> list[tuple[str, str, str]]:
    """返回 [(key, 现状, 动作)]，动作只可能是 'fill'。"""
    current = model.get("params")
    if not isinstance(current, dict):
        current = {}
    out = []
    for key, decl in preset.items():
        if not _has_options(decl):
            continue
        here = current.get(key)
        if _has_options(here or {}):
            continue                                   # 用户/复验数据优先
        now = "缺失" if not isinstance(here, dict) else str(here.get("type") or "text")
        out.append((str(key), now, "fill"))
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true")
    args = ap.parse_args()

    data = json.loads(PROVIDERS.read_text(encoding="utf-8"))
    presets = preset_params()
    rows = data.get("models") or []
    changed: list[dict] = []
    for model in rows:
        mid = str(model.get("id") or "")
        preset = presets.get(mid)
        if not preset:
            continue
        todo = plan_row(model, preset)
        if not todo:
            continue
        changed.append({"id": mid, "keys": [k for k, _, _ in todo], "was": {k: v for k, v, _ in todo}})
        if args.apply:
            params = dict(model.get("params") or {})
            for key, _, _ in todo:
                params[key] = copy.deepcopy(preset[key])
            model["params"] = params

    for row in changed:
        print("%-46s %s" % (row["id"], ", ".join("%s(%s→select)" % (k, row["was"][k]) for k in row["keys"])))
    print("\n待修 %d 条%s" % (len(changed), "" if args.apply else "（dry-run，加 --apply 写回）"))
    if args.apply and changed:
        stamp = time.strftime("%Y%m%d-%H%M%S")
        backup = ROOT / "data" / ("_backup-providers-%s.json" % stamp)
        shutil.copy2(PROVIDERS, backup)
        PROVIDERS.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
        print("已写回，备份：%s" % backup.name)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
