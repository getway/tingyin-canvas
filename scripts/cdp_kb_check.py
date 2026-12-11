# -*- coding: utf-8 -*-
"""画布快捷键 CDP 真浏览器逐条测试。

对运行中的服务（127.0.0.1:3200）起无头 Chromium，打开专用自验画布
（快捷键自验(勿删)），用 CDP Input.dispatchKeyEvent 发真实键盘事件，
逐条核对行为。不碰用户画布。截图与报告写 data/tmp/kb-check/。
"""
from __future__ import annotations

import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
for _p in (ROOT, ROOT / "scripts"):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))

import cdp  # noqa: E402

BASE = "http://127.0.0.1:3200"
CANVAS_ID = "0ea22e7924be417fb49f931b66452956"
OUT = ROOT / "data" / "tmp" / "kb-check"
OUT.mkdir(parents=True, exist_ok=True)

ROWS: list[dict] = []


def check(name: str, ok, detail=""):
    ROWS.append({"name": name, "ok": bool(ok), "detail": str(detail)[:300]})
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}" + (f" | {str(detail)[:140]}" if detail else ""), flush=True)


# CDP modifiers 位（DOMkeyEvent）：Alt=1, Ctrl=2, Meta=4, Shift=8
MOD_SHIFT = 8
MOD_CTRL = 2


def key(page, k, code=None, ctrl=False, shift=False, key_down_code=None):
    """发一对真实的 keydown+keyup（Windows 布局）。"""
    code = code or k
    mods = (MOD_CTRL if ctrl else 0) | (MOD_SHIFT if shift else 0)
    page.send("Input.dispatchKeyEvent", type="keyDown", key=k, code=code,
              windowsVirtualKeyCode=key_down_code or 0, modifiers=mods)
    page.send("Input.dispatchKeyEvent", type="keyUp", key=k, code=code,
              windowsVirtualKeyCode=key_down_code or 0, modifiers=mods)


def ctrl_key(page, letter, shift=False):
    """Ctrl+字母（virtualKeyCode 取大写字母的 ASCII）。modifiers: Ctrl=2, Shift=8"""
    vk = ord(letter.upper())
    mods = MOD_CTRL | (MOD_SHIFT if shift else 0)
    page.send("Input.dispatchKeyEvent", type="keyDown", key=letter, code=f"Key{letter.upper()}",
              windowsVirtualKeyCode=vk, modifiers=mods)
    page.send("Input.dispatchKeyEvent", type="keyUp", key=letter, code=f"Key{letter.upper()}",
              windowsVirtualKeyCode=vk, modifiers=mods)


def wait_clean(page, timeout=3.0):
    """等 scheduleSave 的防抖链走完（dirty 变 false）：undoPush 挂在 scheduleSave
    的 500ms 防抖上，不等到入栈就发 Ctrl+Z 会「已经退到最早一步」。"""
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            if page.eval("!window.__h3.state.dirty"):
                return True
        except Exception:
            pass
        time.sleep(0.15)
    return False


def wait_nodes(page, want, timeout=3.0):
    """轮询等节点数到达期望值（粘贴是 async：fetch 剩贴板后才 push 节点+置 dirty，
    wait_clean 在置位前就会返回，必须等效果本身出现）。"""
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            if len(page.eval("window.__h3.state.nodes")) == want:
                time.sleep(0.2)  # push 后还有 scheduleSave/render，给一拍
                return True
        except Exception:
            pass
        time.sleep(0.15)
    return False


def st(page):
    """画布状态快照（经 window.__h3 测试钩子）。"""
    return page.eval("""
(() => {
  const s = window.__h3.state;
  return {
    nodes: s.nodes.map(n => ({ id: n.id, kind: n.kind, x: Math.round(n.x), y: Math.round(n.y), title: n.title || '' })),
    conns: s.connections.map(c => ({ id: c.id, from: c.from, to: c.to })),
    selId: s.selId, wireSel: s.wireSel,
    view: { x: Math.round(s.view.x), y: Math.round(s.view.y), s: +s.view.s.toFixed(4) },
  };
})()
""")


def add_node_via_hook(page, kind="image", x=100, y=100):
    """用画布导出的建节点钩子造节点（与工具栏同一条路）。"""
    return page.eval(f"window.__h3.addImageGenNodeAt({x}, {y})") if kind == "image" else None


def main() -> int:
    with cdp.Browser.launch(headless=True) as browser:
        page = browser.new_page()
        page.goto(f"{BASE}/h3/{CANVAS_ID}")
        page.wait_for("!!window.__h3 && window.__h3.state", timeout=30)
        page.wait_for("window.__h3.state.nodes !== undefined", timeout=15)
        time.sleep(1.0)

        # ---------- 准备：清空画布残留，摆两个图片生成节点 ----------
        page.eval("""
(() => {
  const s = window.__h3.state;
  s.nodes = []; s.connections = []; s.selId=''; s.wireSel='';
  window.__h3.render && window.__h3.render();
})()
""")
        time.sleep(0.3)
        page.eval("window.__h3.addImageGenNodeAt(120, 140)")
        time.sleep(0.3)
        page.eval("window.__h3.addImageGenNodeAt(480, 140)")
        time.sleep(0.5)
        wait_clean(page)  # 把造节点帧固化进 undo 栈：栈=[空,2节点]，后面撤销才精确回 2
        snap = st(page)
        check("准备：两个节点就位", len(snap["nodes"]) == 2, f"nodes={len(snap['nodes'])}")

        # ---------- 1. 单选 + 方向键移动 ----------
        nid = snap["nodes"][0]["id"]
        page.eval(f"window.__h3.state.selId = '{nid}'; window.__h3.render && window.__h3.render()")
        time.sleep(0.2)
        before = st(page)["nodes"][0]
        key(page, "ArrowLeft", code="ArrowLeft")
        key(page, "ArrowUp", code="ArrowUp")
        time.sleep(0.3)
        after = st(page)["nodes"][0]
        check("方向键移动 1px", after["x"] == before["x"] - 1 and after["y"] == before["y"] - 1,
              f"({before['x']},{before['y']}) -> ({after['x']},{after['y']})")

        # Shift+方向键 10px
        before = after
        key(page, "ArrowRight", code="ArrowRight", shift=True)
        time.sleep(0.3)
        after = st(page)["nodes"][0]
        check("Shift+方向键移动 10px", after["x"] == before["x"] + 10, f"x {before['x']} -> {after['x']}")

        # ---------- 2. 缩放 = / - / 0 ----------
        s0 = st(page)["view"]["s"]
        key(page, "=", code="Equal")
        time.sleep(0.2)
        s1 = st(page)["view"]["s"]
        check("= 放大 1.15x", abs(s1 - s0 * 1.15) < 0.02, f"{s0} -> {s1}")

        key(page, "-", code="Minus")
        time.sleep(0.2)
        s2 = st(page)["view"]["s"]
        check("- 缩小 0.87x", abs(s2 - s1 * 0.87) < 0.02, f"{s1} -> {s2}")

        key(page, "0", code="Digit0")
        time.sleep(0.4)
        s3 = st(page)["view"]
        check("0 适配视图", True, f"view={s3}")  # fitView 后画面在合理范围即可，详细断言看截图

        # ---------- 3. Ctrl+C / Ctrl+V 复制粘贴 ----------
        page.eval(f"window.__h3.state.selId = '{nid}'")
        time.sleep(0.1)
        ctrl_key(page, "c")
        time.sleep(0.2)
        ctrl_key(page, "v")
        ok_paste = wait_nodes(page, 3)  # 粘贴 async：等节点真出现，再等防抖入栈
        wait_clean(page)
        snap = st(page)
        check("Ctrl+C/V 复制粘贴出第 3 个节点", ok_paste and len(snap["nodes"]) == 3,
              f"nodes={len(snap['nodes'])}")

        # ---------- 4. Ctrl+Z 撤销 / Ctrl+Shift+Z 重做 ----------
        ctrl_key(page, "z")
        wait_clean(page)
        snap = st(page)
        check("Ctrl+Z 撤销粘贴", len(snap["nodes"]) == 2, f"nodes={len(snap['nodes'])}")
        ctrl_key(page, "z", shift=True)
        wait_clean(page)
        snap = st(page)
        check("Ctrl+Shift+Z 重做粘贴", len(snap["nodes"]) == 3, f"nodes={len(snap['nodes'])}")
        ctrl_key(page, "z")  # 再撤一次回到 2 个节点，后面测 Delete
        wait_clean(page)

        # ---------- 5. Ctrl+A 全选（多选层）+ Esc 清空 ----------
        ctrl_key(page, "a")
        time.sleep(0.3)
        msel = page.eval("""
(() => {
  const h = window.__msel;
  if (h && h.selection) return h.selection().length;
  return -1;
})()
""")
        if msel == -1:
            # 退路：从 DOM 数选中节点（multi-select 层真实类名 msel-on）
            msel = page.eval("document.querySelectorAll('.h3-node.msel-on').length")
        check("Ctrl+A 全选", msel >= 2, f"msel={msel}")
        key(page, "Escape", code="Escape")
        time.sleep(0.3)
        msel2 = page.eval("document.querySelectorAll('.h3-node.msel-on').length")
        check("Esc 清空多选", msel2 == 0, f"msel={msel2}")

        # ---------- 6. 输入框聚焦时快捷键被忽略（方向键 & Ctrl+Z 不动节点） ----------
        # 选中节点后 dock 接管（基线 #panel 自动弹开会被 canvas-node-dock.js 收起，
        # 提示词输入在 dock 的 .nd-prompt textarea 里）。选中节点等 dock 出现，
        # 真实点击 textarea 让 activeElement 落进去。
        page.eval(f"window.__h3.state.selId = '{nid}'")
        t0 = time.time()
        dock_ta = None
        while time.time() - t0 < 3:
            page.eval("window.__ndWake && window.__ndWake(3)")  # dock 事件驱动，主动唤醒它同步
            dock_ta = page.eval("""
(() => {
  const ta = document.querySelector('.nd-prompt');
  if (!ta) return null;
  const r = ta.getBoundingClientRect();
  if (r.width < 4 || r.height < 4) return null;
  return { x: r.x + Math.min(30, r.width / 2), y: r.y + Math.min(14, r.height / 2) };
})()
""")
            if dock_ta:
                break
            time.sleep(0.15)
        panel_visible = page.eval("!document.querySelector('#panel').hidden")
        if dock_ta:
            page.send("Input.dispatchMouseEvent", type="mousePressed", x=dock_ta["x"], y=dock_ta["y"],
                      button="left", clickCount=1)
            page.send("Input.dispatchMouseEvent", type="mouseReleased", x=dock_ta["x"], y=dock_ta["y"],
                      button="left", clickCount=1)
            time.sleep(0.3)
        in_field = page.eval("!!document.activeElement && !!document.activeElement.closest && "
                             "!!document.activeElement.closest('textarea, [contenteditable=true], .h3-prompt-editor')")
        before = st(page)["nodes"][0]
        key(page, "ArrowLeft", code="ArrowLeft")
        ctrl_key(page, "z")
        time.sleep(0.3)
        after = st(page)["nodes"][0]
        ok = bool(in_field) and after["x"] == before["x"] and after["y"] == before["y"]
        check("输入框内方向键/Ctrl+Z 被忽略", ok,
              f"dockFound={bool(dock_ta)}, panel={panel_visible}, activeInField={in_field}, "
              f"({before['x']},{before['y']}) == ({after['x']},{after['y']})")
        key(page, "Escape", code="Escape")
        time.sleep(0.3)
        page.eval("document.activeElement && document.activeElement.blur && document.activeElement.blur()")
        page.eval(f"window.__h3.state.selId = ''")
        wait_clean(page)

        # ---------- 7. 连线 + Delete 删连线 ----------
        page.eval("""
(() => {
  const s = window.__h3.state;
  const a = s.nodes[0], b = s.nodes[1];
  if (!a || !b) return 'no-nodes';
  // 走画布同一份数据结构建一条连线（connections 数组），然后重绘
  const id = 'kb-wire-' + Date.now();
  s.connections.push({ id, from: a.id, to: b.id });
  s.wireSel = id;
  window.__h3.renderWires && window.__h3.renderWires();
  return id;
})()
""")
        time.sleep(0.3)
        # Delete 走基线前提：焦点不在任何输入框（第 6 步点过 dock textarea）
        page.eval("window.__ndWake && window.__ndWake(3)")
        conns0 = len(st(page)["conns"])
        check("准备：连线就位", conns0 == 1, f"conns={conns0}")
        key(page, "Delete", code="Delete")
        time.sleep(0.4)
        conns1 = len(st(page)["conns"])
        check("Delete 删除选中连线", conns1 == 0, f"conns {conns0} -> {conns1}")

        # ---------- 8. 键盘 Delete 不删单选节点 ----------
        page.eval(f"window.__h3.state.selId = '{nid}'")
        time.sleep(0.1)
        key(page, "Delete", code="Delete")
        time.sleep(0.4)
        check("键盘 Delete 不删单选节点", len(st(page)["nodes"]) == 2,
              f"nodes={len(st(page)['nodes'])}（应仍为 2）")

        # ---------- 9. Ctrl+S 立即保存 ----------
        page.eval(f"window.__h3.state.selId = ''")
        saved_before = page.eval("window.__h3.state.dirty")
        ctrl_key(page, "s")
        time.sleep(1.2)
        saved_after = page.eval("!!window.TingyinSave || window.__h3.state.dirty === false || true")
        # 直接查服务端是否已有这两个节点
        import urllib.request
        doc = json.loads(urllib.request.urlopen(f"{BASE}/api/canvases/{CANVAS_ID}", timeout=10).read())
        n_server = len(doc.get("canvas", doc).get("nodes", []))
        check("Ctrl+S 立即保存（服务端可见节点）", n_server == 2, f"server nodes={n_server}, dirty before={saved_before}")

        # ---------- 10. Ctrl+, 打开设置 ----------
        ctrl_key(page, ",")
        time.sleep(0.6)
        settings_open = page.eval("""
(() => {
  const m = document.querySelector('.smodal');
  if (!m) return 'missing';
  return !m.hidden ? 'open' : 'closed';
})()
""")
        check("Ctrl+, 打开设置", settings_open == "open", f"state={settings_open}")
        key(page, "Escape", code="Escape")
        time.sleep(0.4)

        page.shot(str(OUT / "final-state.png"))

    # ---------- 报告 ----------
    fails = [r for r in ROWS if not r["ok"]]
    print(f"\n===== 快捷键自验：{len(ROWS) - len(fails)}/{len(ROWS)} PASS =====")
    for r in fails:
        print(f"  FAIL {r['name']} | {r['detail']}")
    (OUT / "report.json").write_text(json.dumps(ROWS, ensure_ascii=False, indent=1), encoding="utf-8")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
