# -*- coding: utf-8 -*-
"""探针：多标签同时编辑时，画布默认载入别处最新版本（2026-12-13 用户口径）。

用户原话：「默认加载最新版本的，不要每次再问了」。验三件事：

  1. 别处只把版本号顶新了（内容其实一样）→ 本页静默换基接着存，不刷新、不弹窗；
  2. 别处真的改过内容 → 本页整页重载取最新，刷新后一条 toast 说明，且重载前把
     本页快照备份到 localStorage（`tingyin.canvasConflict.bak.<id>`）；
  3. 两种情况都不许弹三选一（`siteChoose` 一次都不该被调到）。

不碰用户真实画布：自己建一张临时画布，跑完删掉。
"""
from __future__ import annotations

import json
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

from cdp import Browser  # noqa: E402

BASE = "http://127.0.0.1:3200"
SHOT_DIR = ROOT / "data" / "tmp" / "saveguard-check"


def api(method: str, path: str, body: dict | None = None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(BASE + path, data=data, method=method,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=20) as res:
        return json.loads(res.read().decode("utf-8"))


def main() -> int:
    SHOT_DIR.mkdir(parents=True, exist_ok=True)
    steps: list[tuple[str, bool, str]] = []

    created = api("POST", "/api/canvases", {"title": "tmp-saveguard-check", "kind": "h3"})
    cid = (created.get("canvas") or {}).get("id") or ""
    if not cid:
        print("建画布失败：", created)
        return 1

    try:
        with Browser.launch() as browser:
            page = browser.new_page()
            page.goto(BASE + "/h3/" + cid)
            page.wait_for("!!window.__h3 && !!window.__saveGuard", timeout=30)
            # 新画布本来就是 0 个节点：只等 state 挂好，别等 nodes.length。
            page.wait_for("!!window.__h3.state.canvas && !!window.__h3.state.canvas.id",
                          timeout=30)
            time.sleep(1.0)

            # 记一下页面的选择框有没有被调过：调了就是「又问了」。
            page.eval("""(() => {
              window.__probeAsks = 0;
              window.__probeAlive = 1;
              const orig = window.siteChoose;
              window.siteChoose = function (o) { window.__probeAsks += 1; return orig(o); };
              return true;
            })()""")

            # ---- 1) 别处只顶了新版本号，内容一样 → 静默换基 ---------------
            api("POST", "/api/canvases/" + cid + "/touch")
            same = page.eval("""(async () => {
              const st = window.__h3.state;
              const before = Number(st.canvas.updated_at || 0);
              st.baseUpdatedAt = 0;            /* 模拟基线 409 之后的重发 */
              st.dirty = true;
              window.__h3.scheduleSave();
              await new Promise(r => setTimeout(r, 2200));
              return {
                alive: window.__probeAlive === 1,
                asks: window.__probeAsks,
                dirty: !!st.dirty,
                saveState: (document.getElementById('saveState') || {}).textContent || '',
                before: before,
                after: Number(st.canvas.updated_at || 0),
                marks: window.__saveGuard.lastConflict(),
                toasts: (document.getElementById('toast') || {}).textContent || ''
              };
            })()""")
            ok1 = (same.get("alive") and same.get("asks") == 0
                   and same.get("after", 0) > same.get("before", 0)
                   and same.get("saveState") == "已同步")
            steps.append(("内容一样：静默换基接着存，不刷新也不问", ok1,
                          json.dumps(same, ensure_ascii=False)))
            page.shot(str(SHOT_DIR / "01-same-content.png"))

            # ---- 2) 别处真的改过内容 → 备份 + 整页重载取最新 ---------------
            api("PUT", "/api/canvases/" + cid, {
                "title": "tmp-saveguard-check",
                "nodes": [{"id": "probe_remote", "type": "image", "nodeKind": "asset",
                           "name": "probe-remote.png", "x": 520, "y": 260,
                           "w": 332, "h": 220}],
                "connections": [], "base_updated_at": 0})
            page.eval("""(() => {
              const st = window.__h3.state;
              st.nodes.push({ id: 'probe_local', type: 'image', nodeKind: 'asset',
                              name: 'probe-local.png', x: 160, y: 260, w: 332, h: 220 });
              window.__h3.render();
              st.baseUpdatedAt = 0;
              st.dirty = true;
              window.__h3.scheduleSave();
              return true;
            })()""")
            # 重载会把 window 上的东西抹掉：等它回来，再读 toast 与备份。
            time.sleep(2.6)
            page.wait_for("!!window.__h3 && !!window.__saveGuard", timeout=30)
            reloaded = page.eval("""(async () => {
              let toastText = '';
              for (let i = 0; i < 40; i++) {
                const t = document.getElementById('toast');
                if (t && t.classList.contains('show')) { toastText = t.textContent.trim(); break; }
                await new Promise(r => setTimeout(r, 200));
              }
              let bak = null;
              try { bak = JSON.parse(localStorage.getItem('tingyin.canvasConflict.bak.' + %s) || 'null'); }
              catch (e) { bak = null; }
              const st = window.__h3.state;
              return {
                alive: window.__probeAlive === 1,
                asks: window.__probeAsks,
                toast: toastText,
                backupNodes: bak ? (bak.nodes || []).map(n => n.id) : null,
                hasRemote: st.nodes.some(n => n.id === 'probe_remote'),
                hasLocal: st.nodes.some(n => n.id === 'probe_local')
              };
            })()""" % json.dumps(cid))
            ok2 = ((not reloaded.get("alive")) and reloaded.get("hasRemote")
                   and reloaded.get("hasLocal") is False
                   and "已载入别处最新版本" in str(reloaded.get("toast", ""))
                   and "probe_local" in (reloaded.get("backupNodes") or []))
            steps.append(("内容不一样：备份本页 + 整页重载取最新 + 一条说明", ok2,
                          json.dumps(reloaded, ensure_ascii=False)))
            page.shot(str(SHOT_DIR / "02-reloaded.png"))

            # 备份能取回来（用户真要找回时有东西可捞）
            bak = page.eval("""(() => {
              const b = window.__saveGuard.backup(%s);
              return b ? { nodes: (b.nodes || []).length, title: b.title || '' } : null;
            })()""" % json.dumps(cid))
            ok3 = bool(bak) and bak.get("nodes", 0) >= 1
            steps.append(("备份留在本机，__saveGuard.backup() 能取回", ok3,
                          json.dumps(bak, ensure_ascii=False)))
    finally:
        try:
            api("DELETE", "/api/canvases/" + cid + "/purge")
        except Exception as exc:  # noqa: BLE001
            print("清画布失败：", exc)

    for name, ok, detail in steps:
        print(("ok   " if ok else "FAIL ") + name)
        if not ok:
            print("     " + detail)
    print("\n%d/%d 通过；截图 %s" % (sum(1 for _, ok, _ in steps if ok), len(steps), SHOT_DIR))
    return 0 if all(ok for _, ok, _ in steps) else 1


if __name__ == "__main__":
    sys.exit(main())
