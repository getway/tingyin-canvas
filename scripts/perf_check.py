# -*- coding: utf-8 -*-
"""画布页性能体检（可复现基线）。

用途：任何前端/接口改动的性能回归都靠它给同口径数字，不靠感觉。
输出各阶段耗时、真实网络请求数与字节、按接口聚合的耗时、长任务。

用法：
    python scripts/perf_check.py                      # 默认测 34 节点的 MV 画布
    python scripts/perf_check.py --canvas <id>
    python scripts/perf_check.py --heaviest           # 自动挑节点最多的画布
    python scripts/perf_check.py --save               # 结果写入 logs/perf-baseline.json

判据（本仓库当前基线，2026-11-29）：
    34 节点  首节点渲染 ~300ms / load ~640ms / 长任务 0
    162 节点 load ~1075ms / 长任务 2 个合计 ~155ms / 二次打开真实网络 22 个
超过以上数字 50% 再谈优化，否则先找功能 bug。
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from collections import defaultdict
from pathlib import Path

BASE = "http://127.0.0.1:3200"
ROOT = Path(__file__).resolve().parents[1]

NAV_JS = """() => {
  const n = performance.getEntriesByType('navigation')[0] || {};
  return {
    ttfb: Math.round(n.responseStart || 0),
    domReady: Math.round(n.domContentLoadedEventEnd || 0),
    load: Math.round(n.loadEventEnd || 0),
    nodes: document.querySelectorAll('#board [data-id]').length,
  };
}"""

RES_JS = """() => performance.getEntriesByType('resource').map(e => ({
  name: e.name, transfer: e.transferSize || 0,
  dur: Math.round(e.duration), start: Math.round(e.startTime),
}))"""

LONG_JS = "() => window.__longtasks || []"

INIT_JS = """
window.__longtasks = [];
try {
  new PerformanceObserver((l) => {
    for (const e of l.getEntries()) window.__longtasks.push(Math.round(e.duration));
  }).observe({ entryTypes: ['longtask'] });
} catch (err) {}
"""


def heaviest_canvas() -> tuple[str, int]:
    """节点最多、且未删除的画布。"""
    best = ("", 0)
    for f in (ROOT / "data" / "canvases").glob("*.json"):
        try:
            d = json.loads(f.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        c = d.get("canvas", d)
        if c.get("deleted_at"):
            continue
        n = len(c.get("nodes") or [])
        if n > best[1]:
            best = (str(c.get("id") or f.stem), n)
    return best


def measure(ctx, url: str, wait_ms: int = 3000):
    pg = ctx.new_page()
    pg.add_init_script(INIT_JS)
    t0 = time.time()
    pg.goto(url, wait_until="load")
    pg.wait_for_timeout(wait_ms)
    nav = pg.evaluate(NAV_JS)
    res = pg.evaluate(RES_JS)
    longs = pg.evaluate(LONG_JS)
    elapsed = round((time.time() - t0) * 1000)
    pg.close()
    return {"nav": nav, "res": res, "longs": longs, "elapsed": elapsed}


def summarize(m: dict):
    net = [r for r in m["res"] if r["transfer"] > 0]
    agg = defaultdict(lambda: [0, 0, 0, 0])
    for r in m["res"]:
        key = r["name"].split("?")[0].replace(BASE, "")
        if key.startswith("/assets/"):
            key = "/assets/*"
        a = agg[key]
        a[0] += 1
        a[1] += 1 if r["transfer"] == 0 else 0
        a[2] += r["transfer"]
        a[3] = max(a[3], r["start"] + r["dur"])
    return {"nav": m["nav"], "longs": m["longs"], "net": len(net),
            "cached": len(m["res"]) - len(net),
            "bytes_kb": sum(r["transfer"] for r in net) // 1024,
            "last_ms": max((r["start"] + r["dur"]) for r in m["res"]) if m["res"] else 0,
            "by_api": {k: {"n": v[0], "cached": v[1], "kb": v[2] // 1024, "last": v[3]}
                       for k, v in agg.items()}}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--canvas", default="")
    ap.add_argument("--heaviest", action="store_true")
    ap.add_argument("--save", action="store_true")
    ap.add_argument("--wait", type=int, default=3000)
    args = ap.parse_args()

    if args.heaviest:
        cid, n = heaviest_canvas()
        print(f"[perf] 最重画布 {cid}（{n} 节点）")
    else:
        cid = args.canvas or "9c91764593b847c2ac0da60988c923d1"
    if not cid:
        print("[perf] 没找到可用画布", file=sys.stderr)
        return 2

    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print("[perf] 缺 playwright：.venv/Scripts/python.exe -m pip install playwright", file=sys.stderr)
        return 2

    url = f"{BASE}/h3/{cid}"
    report = {"canvas": cid, "url": url, "at": time.strftime("%Y-%m-%d %H:%M:%S")}
    with sync_playwright() as p:
        b = p.chromium.launch()
        ctx = b.new_context(viewport={"width": 1440, "height": 900})   # 空缓存
        cold = summarize(measure(ctx, url, args.wait))
        ctx.new_page().goto(url, wait_until="load")
        hot = summarize(measure(ctx, url, args.wait))
        ctx.close()
        b.close()
    report.update(cold=cold, hot=hot)

    for tag, s in (("冷启动（空缓存）", cold), ("二次打开（有缓存）", hot)):
        print(f"\n=== {tag} ===")
        print(f"  TTFB {s['nav']['ttfb']}ms | DOMReady {s['nav']['domReady']}ms | load {s['nav']['load']}ms")
        print(f"  节点 {s['nav']['nodes']} | 资源 {s['net'] + s['cached']} 条（真实网络 {s['net']}）"
              f" | {s['bytes_kb']}KB | 最晚完成 {s['last_ms']}ms")
        lg = s["longs"]
        print(f"  长任务 {len(lg)} 个，合计 {sum(lg)}ms，最长 {max(lg) if lg else 0}ms")
        top = sorted(s["by_api"].items(), key=lambda kv: -kv[1]["last"])[:6]
        for k, v in top:
            print(f"    {k[:44]:44} ×{v['n']:<4} {v['kb']:>5}KB 最晚 {v['last']}ms")

    if args.save:
        out = ROOT / "logs" / "perf-baseline.json"
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"\n[perf] 已写入 {out.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
