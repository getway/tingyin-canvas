"""修复图片编辑(qwen21-edit)画幅控件不生效：契约有 width/height，但目录没同步。

问题链：
- 工作流节点 12 (ImageScale) 本来就有 width/height 画幅控制，crop=disabled 时会拉伸。
- 契约 config.json 的 standard 已声明 width→12.width / height→12.height。
- 但 data/gen_catalog.json 的 params 只有 prompt/megapixels/seed —— 前端按 catalog
  params 渲染控件，后端 compose 也按它落值，所以 width/height 从未下发。
- 结果：用户点 16:9 无效，输出尺寸由节点 2 的 megapixels 等比缩放决定（跟随底图）。

修法（可重跑）：
1. 节点 12 crop: disabled -> center（居中裁到目标画幅，不拉伸变形）。
2. 用 config 契约重建 catalog 条目的 params / request，补上 width/height。
3. 校验：契约声明的尺寸参数必须出现在 catalog params 里（防复发）。
"""
import json
import os
import shutil
import sys
from datetime import datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WF = os.path.join(ROOT, "workflows", "imported", "qwen21-edit.json")
CFG = os.path.join(ROOT, "workflows", "imported", "qwen21-edit.config.json")
CATALOG = os.path.join(ROOT, "data", "gen_catalog.json")
MODEL_ID = "custom/qwen21-edit"
SIZE_VARS = {"width", "height", "aspect_ratio", "megapixels"}


def backup(path):
    # 备份落 data/tmp（R17）：写在原文件旁边会在仓库根目录留下 *.bak-时间戳，
    # 既进 open_source_check 的 P0（中间产物），也会被误提交。
    tmp = os.path.join(ROOT, "data", "tmp")
    os.makedirs(tmp, exist_ok=True)
    bak = os.path.join(tmp, os.path.basename(path) + ".bak-"
                       + datetime.now().strftime("%Y%m%d-%H%M%S"))
    shutil.copy2(path, bak)
    print("  备份:", os.path.relpath(bak, ROOT))


def main():
    wf = json.load(open(WF, encoding="utf-8"))
    cfg = json.load(open(CFG, encoding="utf-8"))
    cat = json.load(open(CATALOG, encoding="utf-8"))

    # 1. crop -> center
    n12 = wf.get("12")
    if not n12 or n12.get("class_type") != "ImageScale":
        print("节点 12 不是 ImageScale，跳过工作流改动")
    else:
        old = n12["inputs"].get("crop")
        if old != "center":
            backup(WF)
            n12["inputs"]["crop"] = "center"
            n12["_meta"]["title"] = "目标画幅（居中裁剪，不变形；0=跟随原图）"
            json.dump(wf, open(WF, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
            print(f"  节点 12 crop: {old} -> center")

    # 2. 从契约重建 catalog 的 params / request
    table_size = {i["var"]: i for i in cfg.get("standard", [])
                  if i.get("var") in SIZE_VARS}
    rows = [r for r in cat["models"] if str(r.get("id")) == MODEL_ID]
    if len(rows) != 1:
        print("catalog 里没找到唯一的", MODEL_ID, "跳过")
        return
    entry = rows[0]
    params = entry.setdefault("params", {})
    request = entry.setdefault("request", {})
    req_params = request.setdefault("params", {})
    changed = False
    for name, item in table_size.items():
        at = f"{item['node']}.{item['input']}"
        if name not in params:
            params[name] = {"label": "画幅宽" if name == "width" else "画幅高",
                            "type": "number", "default": 0, "min": 0, "max": 8192,
                            "step": 8, "hint": "0=跟随底图比例；非0=居中裁剪到该尺寸（不变形）"}
            changed = True
            print(f"  params +{name}: {at}")
        if name not in req_params:
            req_params[name] = at
            changed = True
            print(f"  request +{name}: {at}")
    if changed:
        backup(CATALOG)
        json.dump(cat, open(CATALOG, "w", encoding="utf-8"), ensure_ascii=False, indent=1)

    # 3. 防复发校验
    missing = [name for name in table_size
               if name not in params or name not in req_params]
    if missing:
        print("校验失败：契约声明但 catalog 缺失的尺寸参数:", missing)
        sys.exit(1)
    print("校验通过：契约声明的尺寸参数均已出现在 catalog params + request")
    print("最终 params keys:", list(params.keys()))


if __name__ == "__main__":
    main()
