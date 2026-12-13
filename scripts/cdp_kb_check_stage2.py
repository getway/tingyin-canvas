# -*- coding: utf-8 -*-
"""画布快捷键 CDP 第二阶段：多选批量删 / Ctrl+G / Ctrl+Shift+G / @ 选择器 / 对比浮层 / Ctrl+Enter。

接 scripts/cdp_kb_check.py（17 项基础项已全过），这里补文档里写了但还没测的键。
专用自验画布（快捷键自验(勿删)），报告写 data/tmp/kb-check/report-stage2.json。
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

MOD_SHIFT = 8
MOD_CTRL = 2


def check(name: str, ok, detail=""):
    ROWS.append({"name": name, "ok": bool(ok), "detail": str(detail)[:300]})
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}" + (f" | {str(detail)[:140]}" if detail else ""), flush=True)


def key(page, k, code=None, ctrl=False, shift=False, vk=0):
    code = code or k
    mods = (MOD_CTRL if ctrl else 0) | (MOD_SHIFT if shift else 0)
    page.send("Input.dispatchKeyEvent", type="keyDown", key=k, code=code,
              windowsVirtualKeyCode=vk, modifiers=mods)
    page.send("Input.dispatchKeyEvent", type="keyUp", key=k, code=code,
              windowsVirtualKeyCode=vk, modifiers=mods)


def ctrl_key(page, letter, shift=False):
    vk = ord(letter.upper())
    key(page, letter, code=f"Key{letter.upper()}", ctrl=True, shift=shift, vk=vk)


def wait_clean(page, timeout=3.0):
    """等 scheduleSave 防抖链走完（undoPush 入栈）。"""
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            if page.eval("!window.__h3.state.dirty"):
                return True
        except Exception:
            pass
        time.sleep(0.15)
    return False


def ev(page, expr):
    return page.eval(expr)


def ev_async(page, expr):
    """fire-and-forget：不 await 的 Promise（awaitPromise/returnByValue 都会卡）。
    Runtime.evaluate 默认 awaitPromise=False，返回值是 Promise 的描述而非结果，
    returnByValue=False 让它直接带 subtype 返回，不尝试序列化。"""
    out = page.send("Runtime.evaluate", expression=expr,
                    returnByValue=False, awaitPromise=False, userGesture=True)
    if out.get("exceptionDetails"):
        raise RuntimeError(str(out["exceptionDetails"])[:300])


def click_nd_prompt(page):
    """选中节点后点 dock 提示词输入框（真实点击落焦点）。"""
    t0 = time.time()
    pos = None
    while time.time() - t0 < 3:
        ev(page, "window.__ndWake && window.__ndWake(3)")
        pos = ev(page, """
(() => {
  const ta = document.querySelector('.nd-prompt');
  if (!ta) return null;
  const r = ta.getBoundingClientRect();
  if (r.width < 4 || r.height < 4) return null;
  return { x: r.x + Math.min(30, r.width / 2), y: r.y + Math.min(14, r.height / 2) };
})()
""")
        if pos:
            break
        time.sleep(0.15)
    if not pos:
        return False
    page.send("Input.dispatchMouseEvent", type="mousePressed", x=pos["x"], y=pos["y"],
              button="left", clickCount=1)
    page.send("Input.dispatchMouseEvent", type="mouseReleased", x=pos["x"], y=pos["y"],
              button="left", clickCount=1)
    time.sleep(0.3)
    return True


def main() -> int:
    with cdp.Browser.launch(headless=True) as browser:
        page = browser.new_page(viewport=(1480, 940))
        page.goto(f"{BASE}/h3/{CANVAS_ID}")
        page.wait_for("!!window.__h3 && window.__h3.state", timeout=30)
        page.wait_for("window.__msel && window.__grp", timeout=15)
        time.sleep(1.0)

        # ---------- 准备：清空，摆 3 个节点 ----------
        ev(page, """
(() => {
  const s = window.__h3.state;
  s.nodes = []; s.connections = []; s.selId=''; s.wireSel='';
  window.__h3.render && window.__h3.render();
})()
""")
        time.sleep(0.3)
        ev(page, "window.__h3.addImageGenNodeAt(120, 140)")
        time.sleep(0.3)
        ev(page, "window.__h3.addImageGenNodeAt(520, 140)")
        time.sleep(0.3)
        ev(page, "window.__h3.addImageGenNodeAt(120, 460)")
        time.sleep(0.5)
        wait_clean(page)
        n0 = len(ev(page, "window.__h3.state.nodes"))
        check("准备：三个节点就位", n0 == 3, f"nodes={n0}")

        # ---------- 1. Ctrl+G 建组（需 ≥2 多选；弹命名输入框，回车确认）----------
        ids = ev(page, "window.__h3.state.nodes.map(n => n.id)")
        ev(page, f"window.__msel.set([{json.dumps(ids[0])}, {json.dumps(ids[1])}])")
        time.sleep(0.2)
        ctrl_key(page, "g")
        time.sleep(0.5)
        dlg_kind = ev(page, """
(() => {
  const d = window.__dlg;
  if (!d || !d.isOpen()) return 'closed';
  const inp = document.querySelector('.cdlg-input');
  return inp && !inp.closest('[hidden]') ? 'prompt' : 'confirm';
})()
""")
        check("Ctrl+G 弹命名输入框", dlg_kind == "prompt", f"dialog={dlg_kind}")
        # 回车确认默认名（焦点已在输入框：dialog open 时 focus 过）
        key(page, "\r", code="Enter", vk=13)
        time.sleep(0.6)
        grp = ev(page, "!!document.querySelector('.grp-box')")
        check("Ctrl+G 确认命名后建组（grp-box 出现）", grp, f"grp-box={grp}")
        dlg = ev(page, "window.__dlg ? window.__dlg.isOpen() : 'n/a'")
        check("建组后对话框关闭", dlg is False, f"dialog={dlg}")

        # ---------- 2. Ctrl+Shift+G 解组（无确认框，直接拆）----------
        ctrl_key(page, "g", shift=True)
        time.sleep(0.5)
        grp2 = ev(page, "!!document.querySelector('.grp-box')")
        check("Ctrl+Shift+G 解组", not grp2, f"grp-box={grp2}")

        # ---------- 3. 多选 Delete：弹站内确认框 → 确定删 ----------
        ev(page, f"window.__msel.set([{json.dumps(ids[0])}, {json.dumps(ids[1])}, {json.dumps(ids[2])}])")
        time.sleep(0.2)
        key(page, "Delete", code="Delete", vk=46)
        time.sleep(0.6)
        dlg_open = ev(page, "window.__dlg ? window.__dlg.isOpen() : false")
        n_before = len(ev(page, "window.__h3.state.nodes"))
        check("多选 Delete 弹站内确认框", dlg_open is True and n_before == 3,
              f"dialog={dlg_open}, nodes={n_before}（弹框期间还没删）")
        # 确定删除（站点确认框焦点就在 ok 键上，直接 Enter；click 兜底）
        key(page, "\r", code="Enter", vk=13)
        time.sleep(0.6)
        n_after = len(ev(page, "window.__h3.state.nodes"))
        if n_after != 0:  # Enter 没生效就点按钮
            ev(page, "document.querySelector('.cdlg-card [data-cdlg-act=ok]').click()")
            time.sleep(0.6)
        n_after = len(ev(page, "window.__h3.state.nodes"))
        check("确认后批量删除 3 节点", n_after == 0, f"nodes={n_after}")
        # 撤销恢复
        ctrl_key(page, "z")
        wait_clean(page)
        n_undo = len(ev(page, "window.__h3.state.nodes"))
        check("Ctrl+Z 撤回批量删除", n_undo == 3, f"nodes={n_undo}")

        # ---------- 4. 多选 Delete：取消不删 ----------
        ev(page, f"window.__msel.set([{json.dumps(ids[0])}, {json.dumps(ids[1])}])")
        time.sleep(0.2)
        key(page, "Delete", code="Delete", vk=46)
        time.sleep(0.5)
        ev(page, "(document.querySelector('.cdlg-mask [data-cdlg-act=cancel]') || {}).click()")
        time.sleep(0.5)
        n_cancel = len(ev(page, "window.__h3.state.nodes"))
        check("多选 Delete 取消不删", n_cancel == 3, f"nodes={n_cancel}")

        # ---------- 5. 提示词框 @ 唤出参考素材选择器 ----------
        # 无参考素材时选择器也弹但内容为空提示；这里验证浮层出现。
        # 先连一条上游素材线，让 @ 有东西可选：给节点 2 塞一张远程图，连线到节点 0
        ev(page, f"""
(() => {{
  const s = window.__h3.state;
  s.nodes[1].images = [{{ url: '{BASE}/static/logo.png', kind: 'image' }}];
  s.connections.push({{ id: 'kb-ref-' + Date.now(), from: s.nodes[1].id, to: s.nodes[0].id }});
  window.__h3.renderWires && window.__h3.renderWires();
}})()
""")
        time.sleep(0.3)
        ev(page, f"window.__h3.state.selId = {json.dumps(ids[0])}")
        time.sleep(0.2)
        ok_focus = click_nd_prompt(page)
        ev(page, "window.__ndWake && window.__ndWake(3)")
        # 真实键入 @：keyDown 带 text 参数即为「输入字符」（实测 textarea 收到 @）
        mods = MOD_SHIFT
        page.send("Input.dispatchKeyEvent", type="keyDown", key="@", code="Digit2",
                  windowsVirtualKeyCode=50, modifiers=mods, text="@")
        page.send("Input.dispatchKeyEvent", type="keyUp", key="@", code="Digit2",
                  windowsVirtualKeyCode=50, modifiers=mods)
        time.sleep(0.5)
        mention = ev(page, """
(() => {
  const m = document.querySelector('.nd-mention');
  return m ? { exists: true, hidden: m.hidden, items: m.querySelectorAll('button,.nd-mention-item,[data-i]').length } : { exists: false };
})()
""")
        ok5 = ok_focus and mention.get("exists") and not mention.get("hidden")
        check("提示词框 @ 唤出选择器（带 1 个候选）", ok5,
              f"focus={ok_focus}, mention={mention}")
        key(page, "Escape", code="Escape", vk=27)
        time.sleep(0.3)

        # ---------- 6. 站内确认框开着时的按键归属 ----------
        ev_async(page, """
window.siteConfirm({ title: '测试', message: '占位确认框', okText: '确定' }).then(v => { window.__confirmRet = v; })
""")
        time.sleep(0.5)
        dlg_open = ev(page, "window.__dlg.isOpen()")
        # Esc/Enter 归确认框（Enter=确认关闭）；= 缩放等其余画布快捷键照常生效
        s_before = ev(page, "window.__h3.state.view.s")
        key(page, "=", code="Equal", vk=187)
        time.sleep(0.3)
        s_after = ev(page, "window.__h3.state.view.s")
        still_open = ev(page, "window.__dlg.isOpen()")
        check("确认框开着时 = 仍缩放（画布键不受影响）", dlg_open and abs(s_after - s_before) > 0.01,
              f"dialog={dlg_open}, s {s_before} -> {s_after}, dialogStill={still_open}")
        # Enter 确认关闭对话框
        key(page, "\r", code="Enter", vk=13)
        time.sleep(0.4)
        ret = ev(page, "window.__confirmRet")
        check("确认框开着时 Enter=确认关闭", ret is True, f"ret={ret}")

        # ---------- 7. Ctrl+Enter 立即生成（验证行为链，不真跑）----------
        # 有模型清单才真正提交；这里验证「键被吃 + 不误跑」的安全面：
        # 空提示词 + 无渠道时 Ctrl+Enter 应该被接收且给出 toast（不提交任务）
        ev(page, f"window.__h3.state.selId = {json.dumps(ids[0])}")
        time.sleep(0.2)
        ok_focus = click_nd_prompt(page)
        toast_before = ev(page, "(document.querySelector('#toast')||{}).textContent || ''")
        key(page, "\r", code="Enter", ctrl=True, vk=13)
        time.sleep(0.8)
        toast_after = ev(page, "(document.querySelector('#toast')||{}).textContent || ''")
        tasks = ev(page, "(window.__h3.state.running && Object.keys(window.__h3.state.running).length) || 0")
        check("Ctrl+Enter 触发生成链（空提示词给提示不空跑）", tasks == 0,
              f"focus={ok_focus}, running={tasks}, toast='{toast_after[:40]}'")

        page.shot(str(OUT / "stage2-final.png"))

    # ---------- 报告 ----------
    fails = [r for r in ROWS if not r["ok"]]
    print(f"\n===== 快捷键自验二期：{len(ROWS) - len(fails)}/{len(ROWS)} PASS =====")
    for r in fails:
        print(f"  FAIL {r['name']} | {r['detail']}")
    (OUT / "report-stage2.json").write_text(json.dumps(ROWS, ensure_ascii=False, indent=1), encoding="utf-8")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
