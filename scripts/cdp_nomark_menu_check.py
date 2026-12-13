# -*- coding: utf-8 -*-
"""用 CDP 真机验「节点右键 → 换回无水印母版」这条入口。

验三件：
  1) 能回溯的节点（豆包产物 + 账本里有来源对话）右键菜单里出现这一项；
  2) 不是豆包产物的节点不出现 —— 判定来自后端只读清单，不靠文件名去猜；
  3) 点了真给该节点加一版并切过去：探针用「已经取过干净版」的那件走 reused 分支，
     不开浏览器、不下载、不产生新内容。

数据全在临时 SIMPLE_HOME 里（自造原档 + 干净版 + 一条账本），不碰真实 data/ 与 assets/。

用法：
    ./.venv/Scripts/python.exe scripts/cdp_nomark_menu_check.py
    ./.venv/Scripts/python.exe scripts/cdp_nomark_menu_check.py --headed
退出码 0 = 全部断言通过。
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import socket
import sys
import tempfile
import threading
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
for path in (ROOT, ROOT / "scripts"):
    if str(path) not in sys.path:
        sys.path.insert(0, str(path))

# 运行数据全部隔离到临时目录：必须在 import app.* 之前设置
TMP_HOME = tempfile.mkdtemp(prefix="cdp-nomark-home-")
os.environ["SIMPLE_HOME"] = TMP_HOME

import cdp  # noqa: E402

OLD = "doubao_1700000000000_0.png"      # 原档（页面上那份）
CLEAN = "doubao_1700000000000_clean_0.png"   # 已取过的母版 → reused 分支
PLAIN = "/static/images/logo.png"
LABEL = "换回无水印母版"

MENU_SCOPE = ".h3-ctx:not(.nd-img-sub):not([hidden]) > .h3-ctx-item"
SNAP = """(() => {
  const m = document.querySelector('.h3-ctx:not(.nd-img-sub):not([hidden])');
  return {
    menuOpen: !!m,
    main: m ? [...m.querySelectorAll(':scope > .h3-ctx-item')]
      .map(b => ((b.querySelector('span') || b).textContent || '').trim()) : [],
    versions: (window.__h3 && window.__h3.state && window.__h3.state.nodes || [])
      .map(n => ({id: n.id, n: (n.images || []).length, url: n.finalUrl || ''})),
    vw: innerWidth, vh: innerHeight
  };
})()"""


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind((cdp.LOOPBACK, 0))
        return int(sock.getsockname()[1])


def start_server(port: int):
    import uvicorn
    from app.main import app as application

    server = uvicorn.Server(uvicorn.Config(application, host=cdp.LOOPBACK, port=port,
                                           log_level="warning"))
    threading.Thread(target=server.run, daemon=True).start()
    deadline = time.time() + 40
    while time.time() < deadline:
        if getattr(server, "started", False):
            return server
        time.sleep(0.1)
    raise RuntimeError("服务没起来")


def seed() -> None:
    """造一件「豆包产物 + 账本 + 已取过的干净版」—— 让点击走 reused，不连浏览器。"""
    home = Path(TMP_HOME)
    out = home / "assets" / "output"
    tasks = home / "data" / "tasks"
    out.mkdir(parents=True, exist_ok=True)
    tasks.mkdir(parents=True, exist_ok=True)
    src = (ROOT / "static" / "images" / "logo.png").read_bytes()
    (out / OLD).write_bytes(src)
    (out / CLEAN).write_bytes(src + b"\x00" * 2048)     # 与旧档不同字节，且 >1KB
    task = {"id": "task_nomark_probe", "provider": "doubao", "status": "succeeded",
            "result": {"remote_task_id": "https://www.doubao.com/chat/1001",
                       "items": [{"name": OLD, "kind": "image"}]}}
    (tasks / "task_nomark_probe.json").write_text(
        json.dumps(task, ensure_ascii=False), encoding="utf-8")


def new_canvas(base: str) -> str:
    body = json.dumps({"title": "CDP 母版菜单探针", "kind": "h3"}).encode()
    req = urllib.request.Request(base + "/api/canvases", data=body, method="POST",
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=15) as res:
        data = json.loads(res.read().decode("utf-8"))
    return str((data.get("canvas") or {}).get("id") or "")


def mouse(page, kind: str, x: float, y: float, button: str = "none", count: int = 0) -> None:
    page.send("Input.dispatchMouseEvent", type=kind, x=x, y=y, button=button, clickCount=count)


def right_click(page, x: float, y: float) -> None:
    mouse(page, "mouseMoved", x, y)
    mouse(page, "mousePressed", x, y, "right", 1)
    mouse(page, "mouseReleased", x, y, "right", 1)


def left_click(page, x: float, y: float) -> None:
    mouse(page, "mouseMoved", x, y)
    mouse(page, "mousePressed", x, y, "left", 1)
    mouse(page, "mouseReleased", x, y, "left", 1)


def center_of(page, selector: str, index: int = 0):
    rect = page.eval(
        "(() => {const a=[...document.querySelectorAll(" + json.dumps(selector) + ")];"
        "const el=a[" + str(index) + "]; if(!el) return null;"
        "const r=el.getBoundingClientRect();"
        "return {x: r.left + r.width/2, y: r.top + r.height/2, w: r.width, h: r.height};})()")
    assert rect and rect["w"] > 4 and rect["h"] > 4, f"找不到可点的 {selector}[{index}]：{rect}"
    return rect


def item_center(page, label: str):
    rect = page.eval(
        "(() => {const a=[...document.querySelectorAll(" + json.dumps(MENU_SCOPE) + ")];"
        "const b=a.find(x=>((x.querySelector('span')||x).textContent||'').trim()==="
        + json.dumps(label) + "); if(!b) return null; const r=b.getBoundingClientRect();"
        "return {x: r.left + r.width/2, y: r.top + r.height/2};})()")
    assert rect, f"菜单里找不到「{label}」"
    return rect


def wait_menu(page, want: str, expect: bool, timeout: float = 8.0):
    """等菜单里出现（或不出现）某项。

    补丁层可能走「缓存里没有就异步拉清单」那条路，菜单项会比菜单晚一两百毫秒 ——
    这里等的是「最终会不会出现」，不是第一帧。
    """
    start = time.time()
    seen = None
    while time.time() - start < timeout:
        seen = page.eval(SNAP)
        if seen["menuOpen"] and (want in seen["main"]) == expect:
            return seen
        time.sleep(0.1)
    return seen


ADD_NODE = """(() => {
  const h = window.__h3, ab = window.__ab;
  const node = ab.addAssetNode(h.state, {url: %s, name: %s, kind: 'image'}, {x: %d, y: %d});
  h.render && h.render();
  ab.renderBridge && ab.renderBridge();
  return node.id;
})()"""


def add_node(page, x: int, y: int, url: str, name: str) -> str:
    return page.eval(ADD_NODE % (json.dumps(url), json.dumps(name), int(x), int(y)))


def card_center(page, node_id: str):
    return center_of(page, f'.h3-node[data-id="{node_id}"] img')


def run(headed: bool, outdir: Path) -> int:
    port = free_port()
    server = start_server(port)
    base = f"http://{cdp.LOOPBACK}:{port}"
    browser = cdp.Browser.launch(headless=not headed, viewport=(1480, 940))
    try:
        seed()
        cid = new_canvas(base)
        assert cid, "建画布失败"
        page = browser.new_page()
        page.goto(f"{base}/h3/{cid}")
        page.wait_for("!!document.querySelector('#board')", what="画布页没打开")
        page.wait_for("!!window.__nomarkStock", what="母版补丁层没加载")

        bean = add_node(page, 560, 330, "/assets/output/" + OLD, "豆包原档")
        plain = add_node(page, 980, 330, PLAIN, "对照图片")
        page.wait_for("document.querySelectorAll('.h3-node img').length >= 2",
                      what="两张卡没渲出来")
        time.sleep(1.8)     # boot 里 1.5s 静默预拉清单

        print("  [1/3] 能回溯的节点：菜单里有「换回无水印母版」", flush=True)
        page.eval("window.__p1=0; window.__p2=0;"
                  "document.addEventListener('contextmenu',()=>window.__p1++,true);"
                  "document.addEventListener('contextmenu',()=>window.__p2++,false);")
        c = card_center(page, bean)
        right_click(page, c["x"], c["y"])
        s = wait_menu(page, LABEL, True)
        if LABEL not in (s or {}).get("main", []):
            diag = page.eval(
                "(async () => { const by = await window.__nomarkStock.stock(true);"
                " const cards = [...document.querySelectorAll('.h3-node')];"
                " return {cid: window.__nomarkStock.canvasId(),"
                "  keys: Object.keys(by || {}),"
                "  cards: cards.map(c => c.getAttribute('data-id')),"
                "  dbg: window.__nomarkStock.debug()}; })()")
            print(f"    诊断：{diag}", flush=True)
        assert LABEL in s["main"], f"菜单项没出现：{s['main']}"
        print(f"    ✓ 菜单：{' / '.join(s['main'])}", flush=True)
        page.shot(str(outdir / "01-menu-bean.png"))

        print("  [2/3] 点的结果：给这个节点加一版并切过去", flush=True)
        before = [x for x in page.eval(SNAP)["versions"] if x["id"] == bean][0]
        p = item_center(page, LABEL)
        left_click(page, p["x"], p["y"])
        waited = page.wait_for(
            "(() => {const n=window.__h3.state.nodes.filter(x=>x.id==="
            + json.dumps(bean) + ")[0]; return n && (n.images||[]).length > "
            + str(before["n"]) + ";})()", timeout=25, what="点完没加新版本")
        after = [x for x in page.eval(SNAP)["versions"] if x["id"] == bean][0]
        assert after["url"].endswith(CLEAN), f"没切到干净版：{after['url']}"
        assert not page.eval(SNAP)["menuOpen"], "点完菜单该收起"
        print(f"    ✓ {before['n']} 版 → {after['n']} 版，当前 {after['url']}"
              f"（{waited:.1f}s）", flush=True)
        page.shot(str(outdir / "02-applied.png"))

        print("  [3/3] 非豆包产物的节点：菜单里没有这一项", flush=True)
        c = card_center(page, plain)
        right_click(page, c["x"], c["y"])
        s = wait_menu(page, LABEL, False)
        assert LABEL not in s["main"], f"对照节点不该出现这一项：{s['main']}"
        print(f"    ✓ 对照节点菜单：{' / '.join(s['main'])}", flush=True)
        page.shot(str(outdir / "03-menu-plain.png"))

        print("\n  ✅ 节点级「换回无水印母版」三项检查全过", flush=True)
        return 0
    except AssertionError as exc:
        print(f"\n  ❌ 断言失败：{exc}", flush=True)
        return 1
    finally:
        try:
            server.should_exit = True
        except Exception:
            pass
        try:
            browser.close()
        except Exception:
            pass


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="CDP 节点右键「换回无水印母版」验证")
    parser.add_argument("--headed", action="store_true")
    parser.add_argument("--out", default="")
    args = parser.parse_args()
    outdir = Path(args.out) if args.out else Path(tempfile.mkdtemp(prefix="cdp-nomark-"))
    outdir.mkdir(parents=True, exist_ok=True)
    print(f"证据目录：{outdir}\n运行数据：{TMP_HOME}\n", flush=True)
    code = run(args.headed, outdir)
    if code == 0:
        shutil.rmtree(TMP_HOME, True)
    raise SystemExit(code)
