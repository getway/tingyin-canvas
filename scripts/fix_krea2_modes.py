# -*- coding: utf-8 -*-
"""修复 custom/krea2-character / krea2-scene 的模式误报。

根因：resource_spec._derive_modes 见 kind=image 且 inputs.images.max>=1
就推导为 ["edit","i2i"]，漏掉 t2i。这两条流实际是纯文生图（参考图槽位是
拆分时保留的可选能力），画布因此把它们标红「不支持文生图」。

修法：显式声明 modes（tool_modes 里 declared 优先于 derived），同时给
t2i / edit / i2i 全部能力，反映流本身的真实能力。不动全局推导逻辑，
避免影响其它模型。可重复运行（幂等）。
"""
import json
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CATALOG = os.path.join(ROOT, "data", "gen_catalog.json")
TARGETS = {
    "custom/krea2-character",
    "custom/krea2-scene",
}
MODES = ["t2i", "text", "edit", "i2i"]

with open(CATALOG, encoding="utf-8") as f:
    data = json.load(f)

changed = 0
for row in data.get("models", []):
    if row.get("id") in TARGETS:
        if row.get("modes") != MODES:
            row["modes"] = MODES
            changed += 1
            print("set modes:", row["id"], "->", MODES)
        else:
            print("already ok:", row["id"])

with open(CATALOG, "w", encoding="utf-8") as f:
    json.dump(data, f, ensure_ascii=False, indent=1)

print("changed:", changed, "| catalog saved")
