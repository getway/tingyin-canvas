# -*- coding: utf-8 -*-
"""新手引导目标契约门禁（AGENTS 7.6）：界面改了，指引必须跟着改。

canvas-guide.js 的步骤用 locate 定位目标，h3.html / 生成处用 data-guide 打锚点。
界面重构时锚点一丢，引导就会高亮错地方或干脆不高亮 —— 浏览器里不一定看得出来，
所以在这里静态对账：每步首选定位器必须还落在真实页面源码上，锚点必须唯一，
每步至少两个独立定位器（主目标 + 兜底）。发布门禁 release_check 已接入。

    python scripts/guide_check.py            # 人读输出
    python scripts/guide_check.py --json     # 机器可读
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
GUIDE_JS = ROOT / "static/js/canvas-guide.js"
PAGE = ROOT / "static/h3.html"
JS_DIR = ROOT / "static/js"

LOCATOR_RX = re.compile(r"'(anchor|id|sel|text)=([^']+)'")


def sources() -> tuple[str, str, str]:
    """页面、其它补丁脚本、两者合并；引导自身不算证据（文案清单会自证）。"""
    page = PAGE.read_text(encoding="utf-8")
    other = "\n".join(p.read_text(encoding="utf-8")
                      for p in sorted(JS_DIR.glob("*.js")) if p.name != GUIDE_JS.name)
    return page, other, page + "\n" + other


def steps_of(js: str) -> list[list[str]]:
    """从唯一一份 steps 清单里按步抽出 locate 数组。"""
    body = js.split("var steps = [", 1)[-1].split("];", 1)[0]
    out = []
    for block in re.findall(r"locate:\s*\[([^\]]*)\]", body, re.S):
        out.append(["%s=%s" % (kind, val) for kind, val in LOCATOR_RX.findall(block)])
    return out


def anchor_names(page: str, js: str) -> list[str]:
    """静态锚点 + 脚本创建元素时打的锚点，都算数。"""
    return (re.findall(r'data-guide="([^"]+)"', page)
            + re.findall(r"setAttribute\(\s*'data-guide'\s*,\s*'([^']+)'", js)
            + re.findall(r"dataset\.guide\s*=\s*'([^']+)'", js))


def hit(kind: str, val: str, page: str, js: str, all_src: str) -> bool:
    """一个定位器还能不能落在真实页面上；sel 只看最稳的一段类名/id。"""
    if kind == "anchor":
        return any(needle in src for needle, src in (
            ('data-guide="%s"' % val, page),
            ("setAttribute('data-guide', '%s'" % val, js),
            ("dataset.guide = '%s'" % val, js),
        ))
    if kind == "id":
        return ('id="%s"' % val) in page or re.search(
            r"\.id\s*=\s*'%s'" % re.escape(val), js) is not None
    if kind == "sel":
        token = re.sub(r"^[.#\[]", "", val).split()[0] if val else ""
        return bool(token) and token in all_src
    if kind == "text":
        return val in page or val in js
    return False


def check() -> dict:
    js = GUIDE_JS.read_text(encoding="utf-8")
    page, other, all_src = sources()
    steps = steps_of(js)
    anchors = anchor_names(page, other)
    issues: list[str] = []

    if len(steps) < 3:
        issues.append("steps 只读到 %d 步，定位器契约没被识别（别把清单拆成两份）" % len(steps))
    for name in sorted(set(anchors)):
        if anchors.count(name) != 1:
            issues.append("锚点 data-guide=\"%s\" 出现 %d 次，会歧义；一个目标只能有一个"
                          % (name, anchors.count(name)))

    for no, locators in enumerate(steps, 1):
        if len(locators) < 2:
            issues.append("第 %d 步只有 %d 个定位器，至少要「主目标 + 兜底」两个"
                          % (no, len(locators)))
        if not locators:
            continue
        kind, val = locators[0].split("=", 1)
        if not hit(kind, val, page, other, all_src):
            issues.append("第 %d 步首选定位器 %s 在页面上已不存在，界面改了没同步引导"
                          % (no, locators[0]))
        if not any(hit(k.split("=", 1)[0], k.split("=", 1)[1], page, other, all_src)
                   for k in locators):
            issues.append("第 %d 步所有定位器都失效，引导会高亮不到目标" % no)

    return {"steps": len(steps), "locators": sum(map(len, steps)),
            "anchors": len(anchors), "issues": issues}


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--json", action="store_true", help="输出 JSON")
    args = ap.parse_args()
    result = check()
    if args.json:
        print(json.dumps(result, ensure_ascii=False))
    else:
        for issue in result["issues"]:
            print("[fail] " + issue)
        if result["issues"]:
            print("给新元素加 data-guide 或改 canvas-guide.js 的 locate，再跑 python scripts/guide_check.py")
        else:
            print("[ok] 引导 %d 步 / %d 个定位器 / %d 个锚点，全部命中"
                  % (result["steps"], result["locators"], result["anchors"]))
    return 1 if result["issues"] else 0


if __name__ == "__main__":
    sys.exit(main())
