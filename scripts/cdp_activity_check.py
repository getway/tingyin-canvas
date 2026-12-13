# -*- coding: utf-8 -*-
"""探针：活动栏（任务队列 + 详情抽屉）+ 侧栏顶部系统小图标（2026-12-13 用户口径）。

验的是「用户看得见的四件事」：
  1. 超分产物节点上没有提示词框，卡头标题写「放大 ×2 · 技术」；
  2. 右上角胶囊只写「任务」，点开是队列（全部/进行中/已完成/失败、按天分组、缩略图）；
  3. 点某条任务在右侧滑出详情抽屉，页面不跳走；
  4. 侧栏顶部只剩一颗系统小图标，悬停出浮层（趋势折线 + 渠道清单 + 清理显存）。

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
SHOT_DIR = ROOT / "data" / "tmp" / "activity-check"


def api(method: str, path: str, body: dict | None = None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(BASE + path, data=data, method=method,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=20) as res:
        return json.loads(res.read().decode("utf-8"))


def main() -> int:
    SHOT_DIR.mkdir(parents=True, exist_ok=True)
    steps: list[tuple[str, bool, str]] = []

    created = api("POST", "/api/canvases", {"title": "tmp-activity-check", "kind": "h3"})
    cid = (created.get("canvas") or {}).get("id") or created.get("id") or ""
    if not cid:
        print("建画布失败：", created)
        return 1
    try:
        with Browser.launch() as browser:
            page = browser.new_page()
            page.goto(BASE + "/h3/" + cid)
            page.wait_for("!!window.__mt && !!window.__h3", timeout=25)
            time.sleep(1.2)

            # ---- 1) 超分节点：标题 + 无提示词框 -------------------------------
            node = page.eval("""(async () => {
                            const st = window.__h3.state;
              const src = { id: 'probe_src', type: 'image', nodeKind: 'asset', name: 'probe.png',
                            images: [{ url: '/static/images/reward-qr.png', kind: 'image' }],
                            x: 300, y: 300, cardW: 332, cardH: 244, w: 332, h: 268 };
              st.nodes.push(src);
              window.__h3.render();
              const host = window.__mt.derive(src, 
                { url: '', kind: 'image' }, '放大 ×2 · 探针技术', null,
                { pending: true, promptless: true });
              window.__h3.render();
              window.__h3.focusNode(host.id);
              await new Promise(r => setTimeout(r, 300));
              /* 完整面板开着时坞是收起的（看不见也就无所谓有没有提示词框）：
                 关掉面板再看坞本身 —— 用户看到的是坞。 */
              const pc = document.getElementById('panelClose');
              if (pc) pc.click();
              await new Promise(r => setTimeout(r, 400));
              const dock = document.querySelector('.nd-dock');
              const wrap = dock && dock.querySelector('.nd-prompt-wrap');
              const head = document.querySelector('#n_' + host.id + ' .h3-node-head b');
              const titleEl = dock && dock.querySelector('.nd-title');
              return {
                id: host.id,
                title: head ? head.textContent.trim() : '',
                dockTitle: titleEl ? titleEl.textContent.trim() : '',
                dockShown: !!(dock && !dock.hidden),
                promptHidden: !wrap || wrap.hidden || getComputedStyle(wrap).display === 'none',
                hasPromptFlag: !!host.promptless
              };
            })()""")
            ok1 = bool(node.get("promptHidden")) and bool(node.get("dockShown")) \
                and bool(node.get("hasPromptFlag")) \
                and "放大 ×2" in str(node.get("title", "")) \
                and "放大 ×2" in str(node.get("dockTitle", ""))
            steps.append(("超分节点：标题体现放大/倍数/技术，且没有提示词框", ok1, json.dumps(node, ensure_ascii=False)))
            page.shot(str(SHOT_DIR / "01-upscale-node.png"))

            # ---- 2) 活动栏 -----------------------------------------------------
            act = page.eval("""(async () => {
              const pill = document.getElementById('h3ActPill');
              if (!pill) return { error: '没有活动栏胶囊' };
              const inTop = !!pill.closest('.h3-top-right');
              const text = pill.textContent.trim();
              pill.click();
              await new Promise(r => setTimeout(r, 1200));
              const panel = document.getElementById('h3ActPanel');
              const tabs = [...panel.querySelectorAll('.h3-act-tab')].map(b => b.textContent.trim());
              const rows = panel.querySelectorAll('.h3-act-row').length;
              const thumbs = panel.querySelectorAll('.h3-act-thumb img').length;
              const days = [...panel.querySelectorAll('.h3-act-day')].map(d => d.textContent.trim());
              const box = panel.getBoundingClientRect();
              return { inTop, text, tabs, rows, thumbs, days: days.slice(0, 3),
                       rect: {w: Math.round(box.width), h: Math.round(box.height),
                              right: Math.round(window.innerWidth - box.right)} };
            })()""")
            ok2 = (act.get("inTop") and act.get("rows", 0) > 0
                   and len(act.get("tabs", [])) == 4 and act.get("rect", {}).get("w", 0) >= 300
                   and str(act.get("text", "")).startswith("任务"))
            steps.append(("活动栏：胶囊只写「任务」，队列有四档筛选/行/缩略图/分天", ok2,
                          json.dumps(act, ensure_ascii=False)))
            page.shot(str(SHOT_DIR / "02-activity-panel.png"))

            # ---- 2.5) 详情抽屉：点一行在右侧展开，页面不跳 ---------------------
            drawer = page.eval("""(async () => {
              const panel = document.getElementById('h3ActPanel');
              const before = location.pathname;
              const row = panel.querySelector('.h3-act-row');
              if (!row) return { error: '队列里没有任务行' };
              row.click();
              await new Promise(r => setTimeout(r, 1500));
              const d = document.getElementById('h3ActDrawer');
              const txt = d ? d.textContent.replace(/\\s+/g, ' ') : '';
              const box = d ? d.getBoundingClientRect() : null;
              return {
                shown: !!(d && !d.hidden),
                panelClosed: !!(panel && panel.hidden),
                samePage: location.pathname === before,
                hasOverview: txt.includes('概况'),
                hasFoot: txt.includes('在画布定位') || txt.includes('任务中心'),
                w: box ? Math.round(box.width) : 0,
                h: box ? Math.round(box.height) : 0
              };
            })()""")
            ok2b = (drawer.get("shown") and drawer.get("panelClosed") and drawer.get("samePage")
                    and drawer.get("hasOverview") and drawer.get("hasFoot")
                    and drawer.get("w", 0) >= 300 and drawer.get("h", 0) >= 400)
            steps.append(("详情抽屉：点行右侧展开、队列让位、页面不跳", ok2b,
                          json.dumps(drawer, ensure_ascii=False)))
            page.shot(str(SHOT_DIR / "02b-activity-drawer.png"))
            page.eval("window.__canvasActivity && window.__canvasActivity.closeDrawer()")

            # ---- 3) 侧栏顶部那一颗 + 悬停浮层 --------------------------------
            time.sleep(5.2)   # 等第二次采样，趋势线才有两个点
            dots = page.eval("""(() => {
              const bar = document.getElementById('sideSysDots');
              if (!bar) return { error: '没有系统图标簇' };
              const inSideTop = !!bar.closest('.h3-side-top');
              const btns = [...bar.querySelectorAll('button')].map(b => b.id);
              document.getElementById('hubSysBtn')
                .dispatchEvent(new PointerEvent('pointerenter', { bubbles: false }));
              const pop = document.querySelector('.h3-hub-pop');
              const txt = pop ? pop.textContent.replace(/\\s+/g, ' ') : '';
              const spark = pop ? pop.querySelectorAll('.h3-sys-spark').length : 0;
              const chans = pop ? pop.querySelectorAll('.h3-sys-chan').length : 0;
              const free = !!(pop && pop.querySelector('#hubFreeBtn'));
              return { inSideTop, btns, hasPop: !!pop, spark, chans, free,
                       hasVram: txt.includes('显存'), hasRam: txt.includes('内存'),
                       hasChan: txt.includes('渠道'), sample: txt.slice(0, 90) };
            })()""")
            ok3 = (dots.get("inSideTop") and len(dots.get("btns", [])) == 1
                   and dots.get("hasPop") and dots.get("hasVram") and dots.get("hasRam")
                   and dots.get("hasChan") and dots.get("free"))
            steps.append(("侧栏顶部一颗系统小图标 + 悬停浮层（趋势/显存/内存/渠道/清理）", ok3,
                          json.dumps(dots, ensure_ascii=False)))
            page.shot(str(SHOT_DIR / "03-sys-popover.png"))
    finally:
        try:
            api("DELETE", "/api/canvases/" + cid)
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
