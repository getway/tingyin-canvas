# -*- coding: utf-8 -*-
"""硬编码审计：把项目里「本该是数据、却写成了代码」的东西列出来。

为什么需要它
------------
「加一个模型/模板/档位要改前端」这类问题不会自己消失，也不会被普通单测发现 ——
它只在某个人第二次抄同一份清单时出现。这个脚本把可疑点按类别列成清单，并提供
`--check` 模式当门禁：新增一处硬编码会让检查失败，修掉一处不会（基线按「不超过」
比对）。已经确认「就该写在代码里」的地方，用行内注释标记：

    const ICON = {...};   // hardcode-ok: 图标路径是渲染细节，不是配置

类别（都是「数据」而不是「代码」）
----------------------------------
  workflow   工作流文件名字面量（换模板要改代码）
  node_id    `'136': {...}` 这种节点号落表（模板改了节点号就静默失效）
  node_id_py Python 里按节点号取节点：`.get("136")` / `["900"]`（同上，而且更难查）
  py_table   模块级清单常量（`X = {...}` 里带 label/workflow 这类字段）
  model_list 模型/工具/档位清单（加一条要改代码）
  loader_table 代码里又抄一份「哪些节点是素材加载器、文件名在哪个字段」
  autogrow_table 代码里又写一份「哪个节点的 autogrow 组有几个槽」
  fallback   「按 id 查目录，查不到就换成清单首项 / 默认模型」（下架一个模型就静默跑成别的）
  endpoint   写死的本地地址、端口、绝对路径（换机器/换端口就坏）
  port       服务端口字面量

为什么加后两条
--------------
2026-12-08 审计发现：**字面量清零并不等于没有内置逻辑**。素材加载器的类表曾经在六个
模块里各存一份（互不一致），autogrow 槽位上限只有一张「只认 MiniMaxH3ReferenceToVideo」
的表 —— 这些都不是「某个值写死了」，而是「同一份知识抄了多份、其中一份落后」，普通门禁
全绿、真机却少一半槽位。这两条规则盯的就是「又抄一份」：

    loader_table   一行里出现两个以上 `"LoadXxx": "字段"` 这种映射
    autogrow_table 一行里出现 `"ref_images": 3` 这种槽位上限定量

唯一合法位置是 `app/node_meta.py`（整份文件标了 data-layer：它就是那份数据的读取器）
和 `workflows/_spec/node_meta.json`（数据本身，不在扫描范围内）。

用法
----
    python scripts/hardcode_audit.py              # 打印清单
    python scripts/hardcode_audit.py --json       # 机器可读
    python scripts/hardcode_audit.py --check      # 门禁：新增即失败
    python scripts/hardcode_audit.py --write-baseline
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BASELINE = ROOT / "scripts" / "hardcode_baseline.json"
SCAN_DIRS = ["app", "static/js", "scripts"]
SCAN_FILES = ["run.py"]
SKIP_PARTS = ("node_modules", ".venv", "assets", "__pycache__")
# 审计脚本自己就是规则定义：docstring 与正则里必然出现「样本」，扫自己没有意义。
SKIP_FILES = {"scripts/hardcode_audit.py"}

OK_MARK = "hardcode-ok"
# 整份文件就是数据层（目录 / 档位表 / 内核绑定表）：这里的「硬编码」是设计，
# 不是遗漏。标了这个字符串的文件不参与审计 —— 但别拿它当万能豁免，
# 数据层之外的代码仍然要按类别逐条看。
DATA_LAYER_MARK = "hardcode-audit: data-layer"
# 界面形态文件（主题、按钮档、导航项）：清单是渲染细节，不是业务模型。
# 这两类标记之外的代码一律按类别审 —— 标记本身也是要 review 的东西。
UI_FORM_MARK = "hardcode-audit: ui-form"

WORKFLOW_RE = re.compile(r"""['"](?:canvas|workflows)/[\w\u4e00-\u9fff.\-]+\.json['"]""")
NODE_ID_RE = re.compile(r"""['"](\d{2,4})['"]\s*:\s*\{""")
MODEL_LIST_RE = re.compile(r"""(?:const|let|var)\s+([A-Z][A-Z0-9_]{2,})\s*=\s*\[""")
PY_TABLE_RE = re.compile(r"^([A-Z][A-Z0-9_]{3,})\s*(?::\s*[^=]+)?=\s*[\[{]", re.M)
OBJECT_ENTRY_RE = re.compile(r"\{\s*[A-Za-z_'\"\u4e00-\u9fff]+")
ENDPOINT_RE = re.compile(r"""(?:127\.0\.0\.1|localhost)(?::\d{2,5})?|[A-Za-z]:\\\\|/Users/|/home/""")
# 「查不到就换成别的」：按 id 在清单里找不到时回退到首项或默认模型。
# 这不是硬编码某个值，而是把「解析失败」悄悄改成「换一个跑」——产物会带着错的
# modelKey 落库，用户看到的模型名和真正执行的对不上（2026-11-29 Krea2 → Qwen 实测）。
# 解析失败要如实上报，不许回退；
# 真正的「压根没指定，走默认」不在此列（那行没有 .find 也没有用户指定的 id）。
FALLBACK_RE = re.compile(r"""\|\|\s*(?:[A-Z][A-Z0-9_]*_MODELS\s*\[\s*0\s*\]|default[A-Z]\w*Model\s*\()""")
# 回退到**字面量 id**：`n.imageModel || 'krea2'`。比上面那条更隐蔽 ——
# 它不是「换个清单项」，而是把某个具体模型名当成"没有值时的默认"。
# 2026-12-01 实测：dock 参数条靠这一行把 74/95 个没存 imageModel 的老节点
# 全显示成 krea2，而 krea2 早在 11-15 就从目录里退役了。默认值只能来自目录。
FALLBACK_LITERAL_RE = re.compile(
    r"""(?:imageModel|modelId|model_id|modelKey|model_key|customModel(?:\.id)?)"""
    r"""\s*(?:\|\||\?\?)\s*['"][\w.\-/]{2,}['"]""")
# 把字面量模型 id 写进节点 / 请求：`imageModel: 'krea2'`、`{"model": "krea2"}`。
# 新建节点、组装请求时的默认值都属于这一类：清单改了这里不会跟着改，
# 于是新节点一出生就绑着一个目录里没有的 id（2026-12-01 Krea2 事故）。
# 只认得纯 ASCII 值：`"model": "窗口来自模型接入里填的值"` 是说明文字不是 id；
# 也放过 `"custom/" + 名字` 这种前缀拼接（命名空间是平台常量，不是某个模型）。
# Python 里按节点号取节点：`.get("136")` / `workflow["132"]` / `params.get("900")`。
# 这类写法比「节点号落表」更难查：表里还能一眼看出是模板结构，散在逻辑里读起来像业务
# 代码。2026-12-08 审计就抓到 anchor_overlap 的 "132"（时长落点）与 snapshots 的 "136"
# （主节点兜底）—— 模板换一颗旋钮，表现是「时长补偿静默跳过」，日志零线索。
# 只认 2~4 位数字：ComfyUI 的节点号在实际模板里都是这个量级，`["0"]` / `["1"]`
# 这类取首项的写法不能被当成节点号（实测误报在 doubao/browser.py 与 cdp 探针里）。
PY_NODE_ID_RE = re.compile(r"""(?:\.get|\[)\s*['"](\d{2,4})['"]\s*[\])]""")
# 代码里又抄一份素材加载器表：`"LoadImage": "image"` / `"VHS_LoadAudio": "audio"`；
# 或元组写法 `("LoadImage", "image")`。
# 只管**加载器**：`Save*` 那类「产物类型」映射是另一件事（名单本身就是判据，见
# workflow_probe.SAVE_NODE_TYPES 的注释），不在这里罚。
LOADER_TABLE_RE = re.compile(
    r"""['"](?:(?:Load|Upload)\w*|VHS_Load\w*)['"]\s*:\s*['"]\w+['"]"""
    r"""|\(\s*['"](?:Load|Upload|VHS_)\w+['"]\s*,\s*['"]\w+['"]\s*\)""")
# 代码里又写一份 autogrow 槽位上限：`"ref_images": 9`。
AUTOGROW_TABLE_RE = re.compile(r"""['"]ref_(?:images|videos|audios)['"]\s*:\s*\d""")
MODEL_ID_LITERAL_RE = re.compile(
    r"""(?:imageModel|image_model|model_id|modelId)\s*[:=]\s*['"][A-Za-z0-9._/-]{2,}['"](?!\s*\+)"""
    r"""|["'](?:model|imageModel)["']\s*:\s*["'][A-Za-z0-9._/-]{2,}["'](?!\s*\+)""")


def _walk() -> list[Path]:
    files: list[Path] = []
    for folder in SCAN_DIRS:
        base = ROOT / folder
        if not base.is_dir():
            continue
        for path in base.rglob("*"):
            if not path.is_file() or path.suffix not in (".py", ".js"):
                continue
            if any(part in SKIP_PARTS for part in path.parts):
                continue
            if path.relative_to(ROOT).as_posix() in SKIP_FILES:
                continue
            files.append(path)
    for name in SCAN_FILES:
        path = ROOT / name
        if path.is_file():
            files.append(path)
    return sorted(files)


def _marked(line: str, context: list[str]) -> bool:
    """行内或上一行标了 hardcode-ok 就放过（带理由的例外，比默默豁免好）。"""
    return OK_MARK in line or (context and OK_MARK in context[-1])


def _block_has_objects(lines: list[str], start: int, limit: int = 40) -> int:
    """从 `const X = [` 往后数对象条目，返回条数（用来区分清单和普通数组）。"""
    count = 0
    depth = 0
    for line in lines[start:start + limit]:
        depth += line.count("[") - line.count("]")
        if OBJECT_ENTRY_RE.search(line):
            count += 1
        if depth <= 0 and ("]" in line):
            break
    return count


def _py_table_is_tools(lines: list[str], start: int, limit: int = 120) -> bool:
    """Python 表里出现 workflow/label 这类字段，说明它是「模型/工具清单」而不是常量映射。"""
    body = "\n".join(lines[start:start + limit])
    return bool(re.search(r"""[\"'](?:workflow|label|modes|aliases)[\"']\s*:""", body))


def scan() -> list[dict]:
    hits: list[dict] = []
    for path in _walk():
        rel = str(path.relative_to(ROOT)).replace("\\", "/")
        text = path.read_text(encoding="utf-8", errors="replace")
        head = "\n".join(text.splitlines()[:30])
        if DATA_LAYER_MARK in head or UI_FORM_MARK in head:
            continue
        lines = text.splitlines()
        is_js = path.suffix == ".js"
        for no, line in enumerate(lines, 1):
            stripped = line.strip()
            if stripped.startswith(("//", "*", "/*", "#")) and OK_MARK not in line:
                continue      # 注释里提到模板名/节点号不算硬编码
            context = lines[max(0, no - 2):no - 1]
            if _marked(line, context):
                continue
            if WORKFLOW_RE.search(line):
                hits.append({"rule": "workflow", "file": rel, "line": no,
                             "text": stripped[:160]})
                continue
            if is_js and NODE_ID_RE.search(line):
                hits.append({"rule": "node_id", "file": rel, "line": no,
                             "text": stripped[:160]})
                continue
            if not is_js and PY_NODE_ID_RE.search(line):
                hits.append({"rule": "node_id_py", "file": rel, "line": no,
                             "text": stripped[:160]})
                continue
            if not is_js and (LOADER_TABLE_RE.search(line) or AUTOGROW_TABLE_RE.search(line)):
                rule = "loader_table" if LOADER_TABLE_RE.search(line) else "autogrow_table"
                hits.append({"rule": rule, "file": rel, "line": no,
                             "text": stripped[:160]})
                continue
            if is_js:
                hit = MODEL_LIST_RE.search(line)
                if hit and _block_has_objects(lines, no - 1) >= 2:
                    hits.append({"rule": "model_list", "file": rel, "line": no,
                                 "text": f"{hit.group(1)} = [...]（{stripped[:80]}）"})
                    continue
            else:
                hit = PY_TABLE_RE.search(line)
                if hit and line.rstrip().endswith(("[", "{")) and _py_table_is_tools(lines, no - 1):
                    hits.append({"rule": "py_table", "file": rel, "line": no,
                                 "text": f"{hit.group(1)}（{stripped[:80]}）"})
                    continue
            if is_js and FALLBACK_RE.search(line):
                hits.append({"rule": "fallback", "file": rel, "line": no,
                             "text": stripped[:160]})
                continue
            if FALLBACK_LITERAL_RE.search(line):
                hits.append({"rule": "fallback", "file": rel, "line": no,
                             "text": stripped[:160]})
                continue
            if MODEL_ID_LITERAL_RE.search(line):
                hits.append({"rule": "model_id", "file": rel, "line": no,
                             "text": stripped[:160]})
                continue
            if is_js and ENDPOINT_RE.search(line) and "location.origin" not in line \
                    and not stripped.startswith(("import", "from")):
                hits.append({"rule": "endpoint", "file": rel, "line": no,
                             "text": stripped[:160]})
    return hits


def _counts(hits: list[dict]) -> dict:
    out: dict[str, int] = {}
    for hit in hits:
        key = f"{hit['file']}::{hit['rule']}"
        out[key] = out.get(key, 0) + 1
    return out


def report(hits: list[dict]) -> None:
    if not hits:
        print("没有发现数据类硬编码。")
        return
    by_rule: dict[str, list[dict]] = {}
    for hit in hits:
        by_rule.setdefault(hit["rule"], []).append(hit)
    for rule in sorted(by_rule):
        rows = by_rule[rule]
        print(f"\n== {rule}（{len(rows)}）")
        for hit in rows[:30]:
            print(f"  {hit['file']}:{hit['line']}  {hit['text']}")
        if len(rows) > 30:
            print(f"  …… 还有 {len(rows) - 30} 处")
    print(f"\n合计 {len(hits)} 处；确认该留在代码里的，行内标 `{OK_MARK}: 理由`。")


def check(hits: list[dict]) -> int:
    if not BASELINE.is_file():
        print(f"缺少基线文件 {BASELINE.name}，先跑 --write-baseline。")
        return 2
    base = json.loads(BASELINE.read_text(encoding="utf-8"))
    known: dict = base.get("counts") or {}
    now = _counts(hits)
    worse = {key: (known.get(key, 0), value) for key, value in now.items()
             if value > known.get(key, 0)}
    better = {key: (known.get(key, 0), value) for key, value in known.items()
              if now.get(key, 0) < value}
    if better:
        print("已经修掉的（把基线调低，别让门禁虚高）：")
        for key, (was, now_v) in sorted(better.items()):
            print(f"  {key}: {was} → {now_v}")
    if worse:
        print("新增的数据类硬编码：")
        for key, (was, now_v) in sorted(worse.items()):
            print(f"  {key}: {was} → {now_v}")
            for hit in _counts_map(hits, key)[:5]:
                print(f"    {hit['file']}:{hit['line']}  {hit['text']}")
        return 1
    print("硬编码没有增加。")
    return 0


def _counts_map(hits: list[dict], key: str) -> list[dict]:
    return [hit for hit in hits if f"{hit['file']}::{hit['rule']}" == key]


def write_baseline(hits: list[dict]) -> int:
    payload = {"note": "硬编码基线：数字是「允许存在的处数」，只减不增。", "counts": _counts(hits)}
    BASELINE.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"已写入 {BASELINE.relative_to(ROOT)}（{sum(payload['counts'].values())} 处）")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="数据类硬编码审计")
    parser.add_argument("--json", action="store_true", help="输出 JSON")
    parser.add_argument("--check", action="store_true", help="门禁模式：新增即失败")
    parser.add_argument("--write-baseline", action="store_true", help="重写基线")
    args = parser.parse_args()
    hits = scan()
    if args.json:
        print(json.dumps(hits, ensure_ascii=False, indent=1))
        return 0
    if args.write_baseline:
        return write_baseline(hits)
    if args.check:
        return check(hits)
    report(hits)
    return 0


if __name__ == "__main__":
    sys.exit(main())
