# -*- coding: utf-8 -*-
"""真机探针：顶栏「未保存 / 已同步」不许自己来回跳。

2026-12-13 用户截图：`豆包画布` 的副标题一直停在「未保存」，看着像存盘在循环。
根因是补丁层 `canvas-tool-flags.js::apply()` 每 1.5 秒把**已经补过的节点**也当成
命中，于是每轮都 `scheduleSave()` —— 基线 `scheduleSave` 写「未保存」、650ms 后
`saveNow` 写「已同步」，两条交替就成了闪烁 + 每 2 秒一条 PUT。

本探针验三件事：

1. 真实画布（豆包画布）只读打开：8 秒内 `#saveState` 文案不变、`PUT /api/canvases/`
   次数为 0（有产物但都补过了，不该再存）；
2. 临时画布上连调三次 `__toolFlags.apply(同一批数据)`：第一次补、后两次必须返回 0
   条（这就是闪烁的回归守卫，改回「命中即 hit」这条立刻红）；
3. 临时画布跑完把节点真的落盘：`promptless` 写进去了，且之后不再有 PUT。

用法：`python scripts/cdp_save_poll_check.py`（服务要在 3200 上跑着）。
"""
from __future__ import annotations

import json
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

from cdp import Browser  # noqa: E402

BASE = "http://127.0.0.1:3200"
REAL = "ff681cdd74754bd1a50150da476a3336"        # 豆包画布（用户截图那一本）
OUT = ROOT / "data" / "tmp" / "save-poll-check"

rows: list[tuple[bool, str, str]] = []


def mark(name: str, ok: bool, detail: str = "") -> None:
    rows.append((bool(ok), name, detail))
    print(("ok   " if ok else "FAIL ") + name + ((" | " + detail) if detail else ""))


def api(path: str, payload: dict | None = None, method: str = "GET") -> dict:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as res:
        return json.loads(res.read().decode("utf-8"))


def puts(browser: Browser, since: float) -> int:
    n = 0
    for ev in browser.events:
        if ev.get("at", 0) < since or ev.get("method") != "Network.requestWillBeSent":
            continue
        req = (ev.get("params") or {}).get("request") or {}
        if str(req.get("method")).upper() == "PUT" and "/api/canvases/" in str(req.get("url")):
            n += 1
    return n


def sample_state(page, seconds: float) -> dict:
    """按 200ms 采样 #saveState，回来统计出现过几种文案、变了几次。"""
    return page.eval("""(async () => {
      const el = document.getElementById('saveState');
      const seen = [];
      const t0 = Date.now();
      while (Date.now() - t0 < %d) {
        const t = el ? el.textContent : '(no #saveState)';
        if (!seen.length || seen[seen.length - 1] !== t) seen.push(t);
        await new Promise(r => setTimeout(r, 200));
      }
      return {values: seen, flips: Math.max(0, seen.length - 1)};
    })()""" % int(seconds * 1000))


def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)

    # ---------------------------------------------------------------- 真实画布
    with Browser.launch() as browser:
        page = browser.new_page()
        page.send("Network.enable")
        page.goto(BASE + "/h3/" + REAL)
        page.wait_for("!!window.__toolFlags && !!window.__h3.state.nodes.length", timeout=40)
        time.sleep(3.0)                        # 让补写/存盘都先跑完一轮
        t0 = time.time()
        got = sample_state(page, 8.0)
        n_put = puts(browser, t0)
        mark("真实画布 8 秒内「未保存/已同步」不跳", got["flips"] == 0,
             "文案序列 %s" % " → ".join(got["values"]))
        mark("真实画布 8 秒内没有多余 PUT", n_put == 0, "PUT=%d" % n_put)
        page.shot(str(OUT / "01-real-canvas.png"))

    # ---------------------------------------------------------------- 临时画布
    created = api("/api/canvases", {"title": "tmp-save-poll"}, method="POST")
    cid = (created.get("canvas") or {}).get("id") or ""
    if not cid:
        mark("建临时画布", False, json.dumps(created, ensure_ascii=False)[:200])
        return 1
    nodes = [
        {"id": "ndPollA", "type": "img", "name": "探针图 A", "x": 120, "y": 120,
         "images": [{"url": "/static/img/logo.png", "w": 64, "h": 64}]},
        {"id": "ndPollB", "type": "img", "name": "探针图 B", "x": 520, "y": 120,
         "images": [{"url": "/static/img/logo.png", "w": 64, "h": 64}]},
    ]
    api("/api/canvases/" + cid, {"title": "tmp-save-poll", "icon": "🧪",
                                 "nodes": nodes, "connections": [],
                                 "viewport": {"x": 0, "y": 0, "s": 1},
                                 "base_updated_at": 0}, method="PUT")

    with Browser.launch() as browser:
        page = browser.new_page()
        page.send("Network.enable")
        page.goto(BASE + "/h3/" + cid)
        page.wait_for("!!window.__toolFlags && !!window.__h3.state.nodes.length", timeout=40)
        time.sleep(2.0)

        # apply 连调三次：只有第一次算「改过」
        out = page.eval("""(() => {
          const ids = {'probe/model-a': 'upscale'};
          const st = window.__h3.state;
          const map = {};
          st.nodes.forEach(n => { if (n && n.id) map[n.id] = 'probe/model-a'; });
          const a = window.__toolFlags.apply(ids, map).length;
          const b = window.__toolFlags.apply(ids, map).length;
          const c = window.__toolFlags.apply(ids, map).length;
          return {a: a, b: b, c: c,
                  flagged: st.nodes.filter(n => n.promptless === true).length};
        })()""")
        mark("apply 只在真改过的时候报命中", out["a"] >= 2 and out["b"] == 0 and out["c"] == 0,
             "三次返回 %d / %d / %d，已标 %d 张" % (out["a"], out["b"], out["c"], out["flagged"]))

        # apply 触发的那一次存盘（未保存 → 已同步）是应该发生的，先等它收尾再采样
        time.sleep(2.4)

        t1 = time.time()
        got2 = sample_state(page, 6.0)
        n_put2 = puts(browser, t1)
        mark("临时画布 6 秒内文案不跳", got2["flips"] == 0,
             "文案序列 %s" % " → ".join(got2["values"]))
        mark("临时画布 6 秒内最多一条收尾 PUT", n_put2 <= 1, "PUT=%d" % n_put2)
        page.shot(str(OUT / "02-temp-canvas.png"))

    saved = api("/api/canvases/" + cid)
    flags = [n.get("promptless") for n in (saved.get("canvas") or {}).get("nodes") or []]
    mark("补写真的落盘", all(f is True for f in flags) and len(flags) >= 2, "promptless=%s" % flags)

    try:
        api("/api/canvases/" + cid, method="DELETE")
    except Exception as exc:                    # noqa: BLE001
        print("清临时画布失败：%s" % exc)

    total = len(rows)
    good = sum(1 for ok, _, _ in rows if ok)
    print("\n%d/%d 通过；截图 %s" % (good, total, OUT))
    return 0 if good == total else 1


if __name__ == "__main__":
    raise SystemExit(main())
