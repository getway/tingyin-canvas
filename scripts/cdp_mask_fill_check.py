# -*- coding: utf-8 -*-
"""用 CDP 真开浏览器，验蒙版工作室的「填充内部」（2026-12-14）。

为什么有这个开关（远程实例现场）：用户沿猫眼描了**一圈边**，以为「圈住 = 选中」，
送进工作流的 alpha 洞只有 1954px（bbox 107×79 里占 23.1%），产物却把整块涂了 ——
重绘面积是选区的 3.5 倍，边缘多出一圈浅蓝描边（用户原话「局部重绘怎么有线」）。

只验前端这一件事，不跑生成链路：
  · 建画布 → 注入一张图节点 → 真调 __maskstudio.open(id, 'inpaint')；
  · 用真鼠标按一圈（笔刷 24px），断言底栏出现「选区像一圈描边」提示（空心判据）；
  · 点「填充内部」→ 选区像素显著变大、提示消失（圈内真的被选上）；
  · 撤销一次 → 回到描边那一圈（旧笔画折叠成快照，退得回去）；
  · 四个 mini 按钮互不重叠、文字不被截（加按钮最容易把这一排挤成豆腐块）。

用法：
    ./.venv/Scripts/python.exe scripts/cdp_mask_fill_check.py
    ./.venv/Scripts/python.exe scripts/cdp_mask_fill_check.py --headed
    SIMPLE_PROBE_BASE=http://127.0.0.1:3210 ./.venv/Scripts/python.exe scripts/cdp_mask_fill_check.py
退出码 0 = 全部断言通过。
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
for path in (ROOT, ROOT / "scripts"):
    if str(path) not in sys.path:
        sys.path.insert(0, str(path))

import cdp  # noqa: E402

IMG = "/static/images/logo.png"
BASE = os.environ.get("SIMPLE_PROBE_BASE", "http://127.0.0.1:3200")

COUNT_SEL = """(() => {
  const c = document.getElementById('mksMask');
  if (!c || !c.width) return -1;
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  let n = 0;
  for (let i = 3; i < d.length; i += 4) if (d[i] > 20) n++;
  return n;
})()"""

INFO = "(() => {const e=document.getElementById('mksInfo'); return e? e.textContent : '';})()"


def mouse(page, kind: str, x: float, y: float, button: str = "none", count: int = 0) -> None:
    page.send("Input.dispatchMouseEvent", type=kind, x=x, y=y, button=button, clickCount=count)


def loop_stroke(page, cx: float, cy: float, r: float, steps: int = 16) -> None:
    """按住左键绕一圈再松手：模拟用户「描边」而不是「涂满」。"""
    mouse(page, "mouseMoved", cx + r, cy)
    mouse(page, "mousePressed", cx + r, cy, "left", 1)
    for i in range(1, steps + 1):
        a = i / steps * 6.283185307
        mouse(page, "mouseMoved", cx + r * math.cos(a), cy + r * math.sin(a))
        time.sleep(0.012)
    mouse(page, "mouseReleased", cx + r, cy, "left", 1)
    time.sleep(0.2)


def center_of(page, selector: str):
    rect = page.eval(
        "(() => {const el=document.querySelector(" + json.dumps(selector) + ");"
        "if(!el) return null; const r=el.getBoundingClientRect();"
        "return {x: r.left + r.width/2, y: r.top + r.height/2, w: r.width, h: r.height};})()")
    assert rect and rect["w"] > 4 and rect["h"] > 4, f"找不到 {selector}：{rect}"
    return rect


def click_act(page, act: str) -> None:
    c = center_of(page, f'[data-mks-act="{act}"]')
    mouse(page, "mouseMoved", c["x"], c["y"])
    mouse(page, "mousePressed", c["x"], c["y"], "left", 1)
    mouse(page, "mouseReleased", c["x"], c["y"], "left", 1)
    time.sleep(0.25)


def prepare(page) -> str:
    page.goto(f"{BASE}/h3")
    page.wait_for("!!document.querySelector('#board')", what="画布页没打开")
    cid = page.eval(
        "fetch('/api/canvases', {method:'POST',headers:{'Content-Type':'application/json'},"
        "body:JSON.stringify({title:'CDP 蒙版填充探针',kind:'h3'})})"
        ".then(r=>r.json()).then(d=>(d.canvas&&d.canvas.id)||'')")
    assert cid, "建画布失败"
    page.goto(f"{BASE}/h3/{cid}")
    page.wait_for("!!(window.__h3 && window.__h3.state && window.__h3.state.canvas)",
                  timeout=45, what="画布没加载")
    nid = page.eval(
        "(() => {const h=window.__h3, ab=window.__ab;"
        "const n=ab.addAssetNode(h.state,{url:%s,name:'cdp-mask-fill',kind:'image'},{x:620,y:340});"
        "h.render&&h.render(); ab.renderBridge&&ab.renderBridge(); return n.id;})()"
        % json.dumps(IMG))
    page.wait_for("document.querySelectorAll('.h3-node img').length >= 1", what="素材卡没渲出图片")
    time.sleep(0.3)
    page.eval("window.__maskstudio.open(%s,'inpaint')" % json.dumps(nid))
    page.wait_for("!!(document.getElementById('mksModal') && !document.getElementById('mksModal').hidden)",
                  what="蒙版工作室没打开")
    page.wait_for("!!(document.getElementById('mksImg') && document.getElementById('mksImg').width>4)",
                  what="选区画板没渲出")
    time.sleep(0.3)
    return nid


def button_probe(page) -> list[dict]:
    return page.eval("""(() => {
      return Array.prototype.map.call(
        document.querySelectorAll('[data-mks-act="undo"],[data-mks-act="fill"],'
          + '[data-mks-act="invert"],[data-mks-act="clear"]'),
        el => { const r = el.getBoundingClientRect();
          return {act: el.getAttribute('data-mks-act'), l: r.left, r: r.right, w: r.width, h: r.height,
                  clipped: el.scrollWidth > el.clientWidth + 1}; });
    })()""")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--headed", action="store_true")
    args = ap.parse_args()

    outdir = ROOT / "data" / "tmp" / "mask-fill-check"
    outdir.mkdir(parents=True, exist_ok=True)
    with cdp.Browser.launch(headless=not args.headed) as browser:
        page = browser.new_page()
        prepare(page)
        vis = page.eval("document.visibilityState")
        assert vis == "visible", f"页面是 {vis}：CDP 灌的鼠标事件会被静默丢弃"

        # 笔刷调细（24px），这样描出来的是环不是实心块
        assert page.eval("(() => {const e=document.getElementById('mksSize');"
                         "e.value='24'; e.dispatchEvent(new Event('input',{bubbles:true}));"
                         "return Number(e.value);})()") == 24

        box = center_of(page, "#mksImg")
        r = min(box["w"], box["h"]) * 0.26
        loop_stroke(page, box["x"], box["y"], r)
        hollow = page.eval(COUNT_SEL)
        info0 = page.eval(INFO)
        assert hollow > 200, f"描一圈没落笔（选区像素 {hollow}）"
        assert "填充内部" in info0, f"空心提示没出现：{info0!r}"
        print(f"  [1/4] 描一圈：选区 {hollow} px，底栏提示「{info0}」", flush=True)
        page.shot(str(outdir / "01-hollow.png"))

        # 按钮排布：加进来第五个动作后，这一排最容易挤成豆腐块
        btns = button_probe(page)
        acts = [b["act"] for b in btns]
        assert acts == ["undo", "fill", "invert", "clear"], f"按钮不全或顺序变了：{acts}"
        for a, b in zip(btns, btns[1:]):
            assert b["l"] >= a["r"] - 0.5, f"{a['act']} 与 {b['act']} 重叠：{a['r']} > {b['l']}"
        for b in btns:
            assert b["w"] >= 38, f"{b['act']} 太窄：{b['w']}"
            assert not b["clipped"], f"{b['act']} 文字被截：scrollWidth > clientWidth"
        print(f"  [2/4] 按钮排布：宽 {[round(b['w']) for b in btns]}，无重叠、文字不截", flush=True)

        # 填充内部：圈内整块被选上
        click_act(page, "fill")
        filled = page.eval(COUNT_SEL)
        info1 = page.eval(INFO)
        assert filled > hollow * 1.8, f"填充后选区没变大：{hollow} → {filled}"
        assert "填充内部" not in info1, f"填充完还挂着空心提示：{info1!r}"
        print(f"  [3/4] 填充内部：{hollow} → {filled} px（×{filled / hollow:.2f}），提示已消", flush=True)
        page.shot(str(outdir / "02-filled.png"))

        # 撤销一次：退回描边那一圈（两张快照连成基线）
        click_act(page, "undo")
        back = page.eval(COUNT_SEL)
        assert abs(back - hollow) <= max(40, hollow * 0.1), f"撤销没退回描边：{hollow} → {back}"
        print(f"  [4/4] 撤销：回到 {back} px（原 {hollow}）", flush=True)
        page.shot(str(outdir / "03-undone.png"))

        # 探针图（/static/images/logo.png）会触发一个 /api/media-size 404，与本用例无关
        real_errors = [e for e in browser.console_errors if "media-size" not in e]
        assert not real_errors, f"控制台报错：{real_errors[:3]}"
        assert not browser.exceptions, f"页面异常：{browser.exceptions[:3]}"
        print(f"\n  全部通过。截图：{outdir}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
