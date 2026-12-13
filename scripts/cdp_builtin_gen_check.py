# -*- coding: utf-8 -*-
"""CDP 真浏览器逐条跑全部内置生图 / 生视频工作流（真 ComfyUI、真任务链）。

与另两条探针的分工
------------------
`live_all_check.py` 直接调 ComfyUI，证明「模板能出产物」；
`cdp_full_flow.py` / `cdp_image_gen_check.py` 用假执行器，证明「界面点得到、载荷对」。
这一条补的是中间那层：**真浏览器 → 真建节点 → 真选内置模型 → 真上传素材 → 真点生成
→ 真 ComfyUI → 真任务完成 → 节点上出现真产物**。少任何一环都不算通过。

隔离：只新建一张临时画布，不碰用户已有画布；素材用 `live_all_check` 自造的那套。
服务地址由 SIMPLE_BASE 指定（默认 3200），ComfyUI 仍走仓库 .env 的配置。

覆盖边界（报告里 FAIL 怎么读）
------------------------------
本脚本驱动的是「通用节点 + 模型下拉 + 右键派生工具」这条主路径。下列用例需要**专用 UI
槽位**，不是普通参考连线能替代，本脚本不驱动、报 FAIL 只能说明「脚本没接专用槽」，
不能据此判断产品坏了 —— 这几条由 `live_all_check.py` 真 ComfyUI 覆盖：

  * qwen21-turbo-edit：多图编辑要按编号把图塞进 LoadImage 425/431 槽（提示词 `<image1>`）；
  * h3-lipsync / h3-lipsync-anchor：drive_audio 要挂 H3 专用音频槽（非普通参考连线）；
  * h3-anchor / h3-continuum：context_video 走 h3-anchor-source 专用接续槽；
  * vsr-kandinsky-*：video.upscale 派生入口 2026-12-09 起默认绑 kandinsky
    （2026-12-13 合并为一条 builtin/vsr-kandinsky-sr2，倍数是参数，验 2 倍档）；
    若本机没装 kandinsky6-sr 节点包/权重，真跑会 FAIL（如实暴露环境缺失），
    脚本不替它判 SKIP —— 要把这条关掉请去「设置 → 画布工具」写空串。

要验证这些专用槽的 UI 交互，应走 `cdp_full_flow.py` 的对应专项用例，而非本脚本。

用法：
    ./.venv/Scripts/python.exe scripts/cdp_builtin_gen_check.py
    ./.venv/Scripts/python.exe scripts/cdp_builtin_gen_check.py --only builtin/qwen21-turbo-t2i
    ./.venv/Scripts/python.exe scripts/cdp_builtin_gen_check.py --quick
退出码 0 = 全部通过。报告落在 data/tmp/cdp-builtin-gen-<ts>/。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
for _p in (ROOT, ROOT / "scripts"):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))

import cdp  # noqa: E402
import cdp_ui_workflow_check as ui  # noqa: E402
import live_all_check as live  # noqa: E402

BASE = os.environ.get("SIMPLE_BASE") or "http://127.0.0.1:3200"
GENERIC_PROMPT = "一只橘猫坐在窗边，午后侧光，镜头缓慢推近"
# 主干路径代表集：纯文生图 2 条 + 图生视频 2 条，都是「选模型→写词→生成」一条直线，
# 不含图生图（@IMG 引用）与派生工具（右键→放大）这两条需要专门 UI 交互的路径。
QUICK_IDS = ("builtin/qwen21-turbo-t2i", "builtin/moss-t2i",
             "builtin/h3-lossless", "builtin/h3-full-single")


# ------------------------------------------------------------------ 用例表

def built_cases() -> list[dict]:
    """live_all 的 15 条 + builtin_apps 里新增但还没进真跑清单的超分条目。"""
    rows = [dict(c) for c in live.CASES if c.get("expect") in ("image", "video")]
    known = {c["id"] for c in rows}
    spec = json.loads((ROOT / "workflows/_spec/builtin_apps.json").read_text(encoding="utf-8"))
    for app in spec.get("apps") or []:
        if app.get("id") in known or not app.get("ship"):
            continue
        if app.get("kind") != "upscale":
            continue
        video = str(app.get("tool") or "") == "video"
        rows.append({"id": app["id"], "kind": "upscale", "expect": "video" if video else "image",
                     "values": {"source": "@DRV" if video else "@IMG"}})
    return rows


def files_of(case: dict, names: dict[str, str]) -> list[Path]:
    """按用例声明的素材占位符挑文件；顺序 = 图片 / 驱动音 / 接续视频。"""
    values = case.get("values") or {}
    refs = case.get("refs") or {}
    flat = json.dumps({"values": values, "refs": refs}, ensure_ascii=False)
    out = []
    for token, filename in (("@IMG", live.IMG_NAME), ("@DRV", live.DRV_NAME),
                            ("@CTX", live.CTX_NAME)):
        if token in flat and names.get(token):
            path = live.input_dir() / filename
            if path.is_file():
                out.append(path)
    return out


def node_kind(case: dict) -> str:
    return "video" if case.get("expect") == "video" else "image-gen"


# 派生工具入口：case id → (slotId, tier)。档位取绑定里最小的一档（最快、够验真）。
UPSCALE_SLOT = {
    # 2026-12-13 老槽位 image.upscale.fast（「快速放大（固定 4 倍）」）已退役：放大统一成
    # 「一条工作流 + 倍数/长边参数」，esrgan 也随之在应用库下架、没有画布入口。
    # 留一行空槽位只为把这条用例标成 SKIP —— 不写它就会掉进「双击 + 模型下拉」那条路，
    # 撞「下拉里没有这个模型」，把「已下架」误报成「功能坏了」。
    "builtin/upscale-esrgan": ("", None),
    "builtin/upscale-vosr2-seedvr2": ("image.upscale", 2048),
    # 2026-12-13：kandinsky 与 video 一致，倍数合成一条槽位、值用纯数字（与契约枚举逐字一致）。
    "builtin/upscale-kandinsky-sr2": ("image.upscale", "2"),
    # 2026-12-13 合并：x2/x4 两条 VSR 合成一条，档位值改纯数字（与契约枚举逐字一致），
    # 一条用例跑完 2 倍档就验过了整条链（4 倍只差参数值，不必多花一次真跑）。
    "builtin/vsr-kandinsky-sr2": ("video.upscale", "2"),
    # 局部重绘 / 元素移除 / 扩图：与 esrgan 同构（ref=input_image / accept=image / 无 tier），
    # 走右键派生工具，不是模型下拉里的一条。
    "builtin/qwen21-turbo-inpaint": ("image.inpaint", None),
    "builtin/qwen21-turbo-remove": ("image.remove", None),
    "builtin/qwen21-turbo-outpaint": ("image.outpaint", None),
}


def run_upscale(page, case: dict, names: dict[str, str], index: int) -> dict:
    """派生工具路径：上传素材成宿主节点 → __toolLinks.run(slot) → 等落新节点产物。

    `__toolLinks.run` 与右键「放大图片…」是同一条实现（tool-links.js），不是另造的捷径：
    真提交到 /api/gen/tasks、真 ComfyUI、真 poll、真 commitDerived 落节点。
    """
    started = time.time()
    row = {"id": case["id"], "expect": case.get("expect"), "kind": case.get("kind")}
    try:
        slot, tier = UPSCALE_SLOT[case["id"]]
        if not slot:
            row.update({"ok": False, "skip": True,
                        "detail": "这条应用没有画布入口（已从工具清单下架），没东西可跑",
                        "seconds": round(time.time() - started)})
            return row
        # 入口没绑应用（用户在设置里关掉了这条），右键菜单里根本没这条，
        # 直接判 skip —— 空等一个超时只会把「用户关掉了」误报成「功能坏了」。
        bound = page.eval("""(() => {
          const tl = window.__toolLinks;
          const b = tl && tl.sync && tl.sync(%s);
          return !!(b && b.bound && b.app && b.app.id);
        })()""" % json.dumps(slot))
        if not bound:
            row.update({"ok": False, "skip": True,
                        "detail": "派生入口 %s 未绑定应用（本机环境未配置）" % slot,
                        "seconds": round(time.time() - started)})
            return row
        files = files_of(case, names)
        if not files:
            raise RuntimeError("超分用例缺素材 @IMG/@DRV")
        ui.upload(page, files[:1])
        # 宿主素材节点自己就带一张图，判定必须只看 run 之后新落的派生节点，
        # 否则第一帧就把宿主图当产物收了（假绿）。
        before_n = page.eval("(window.__h3.state.nodes || []).length")
        host = page.eval("(window.__h3.state.nodes.slice(-1)[0] || {}).id || ''")
        if not host:
            raise RuntimeError("上传后找不到宿主节点")
        ok = page.eval("""(() => {
          const tl = window.__toolLinks;
          if (!tl || typeof tl.run !== 'function') return false;
          tl.run(%s, %s, %s).catch(() => {});
          return true;
        })()""" % (json.dumps(slot), json.dumps(host),
                   json.dumps({"tier": tier, "quiet": True}) if tier is not None
                   else json.dumps({"quiet": True})))
        if not ok:
            raise RuntimeError("__toolLinks.run 不可用（脚本没加载？）")
        # 派生工具把产物落进新建节点，监听「新增节点里有产物」。
        deadline = time.time() + timeout_of(case)
        t0 = time.time()
        while time.time() < deadline:
            snap = page.eval("""(() => {
              const ns = window.__h3.state.nodes || [];
              for (let i = ns.length - 1; i >= %d; i--) {
                const n = ns[i];
                const imgs = (n.images || []).filter(Boolean).length;
                const url = (typeof (n.segments||[])[0]?.result === 'string'
                             ? (n.segments||[])[0].result : '') || '';
                if (imgs || url) return {url: (n.images||[]).slice(-1)[0] || url};
              }
              return {url: ''};
            })()""" % before_n)
            url = norm_url(snap.get("url"))
            if url:
                row.update(verify(page, {"url": url}, row["expect"]))
                row.update({"picked": {"slot": slot, "tier": tier},
                            "seconds": round(time.time() - started),
                            "file_ms": int((time.time() - t0) * 1000),
                            "files": [p.name for p in files]})
                return row
            err = page.eval("""(() => {
              const t = document.querySelector('#toast .err, .toast.err');
              return (t && t.innerText || '').slice(0, 200);
            })()""")
            if err:
                row.update({"ok": False, "detail": err[:200],
                            "seconds": round(time.time() - started)})
                return row
            time.sleep(1.0)
        row.update({"ok": False, "detail": "派生工具超时没有产物",
                    "seconds": round(time.time() - started)})
        return row
    except Exception as exc:  # noqa: BLE001
        row.update({"ok": False, "detail": "%s: %s" % (type(exc).__name__, exc),
                    "seconds": round(time.time() - started)})
        return row


def norm_url(value) -> str:
    """视频产物在 state 里是 `{url, kind}` 对象，图片是纯字符串；统一成字符串。"""
    if isinstance(value, dict):
        return str(value.get("url") or value.get("path") or value.get("src") or "")
    return str(value or "")


def prompt_of(case: dict) -> str:
    return str((case.get("values") or {}).get("prompt") or GENERIC_PROMPT)


def timeout_of(case: dict) -> float:
    return 600.0 if case["id"] == "builtin/h3-continuum" else 420.0


# ------------------------------------------------------------------ 判定

def verify(page, result: dict, expect: str) -> dict:
    """产物必须是真的能取回的字节，且扩展名与期望类型一致。"""
    url = norm_url(result.get("url"))
    if not url:
        return {"ok": False, "detail": "节点上没有产物 URL"}
    suffix = ".mp4" if expect == "video" else ".png"
    if not url.lower().split("?")[0].endswith(suffix):
        return {"ok": False, "detail": "产物类型不对：%s（期望 %s）" % (url[-60:], suffix)}
    try:
        with urllib.request.urlopen(BASE + url, timeout=20) as res:
            body = res.read(2048)
            size = int(res.headers.get("Content-Length") or len(body))
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "detail": "产物取不回来：%s" % exc}
    if size < 1024:
        return {"ok": False, "detail": "产物太小：%d B" % size}
    return {"ok": True, "url": url, "bytes": size}


def clear_canvas(page) -> None:
    """每条用例前清空临时画布，保证双击落点永远是空白、上传宿主不带旧引用。"""
    page.eval("""(() => {
      const s = window.__h3 && window.__h3.state;
      if (!s) return;
      s.nodes = []; s.connections = []; s.selId = ''; s.panelId = '';
      window.__h3.render && window.__h3.render();
    })()""")
    time.sleep(0.3)


def run_one(page, case: dict, names: dict[str, str], index: int) -> dict:
    started = time.time()
    row = {"id": case["id"], "expect": case.get("expect"), "kind": case.get("kind")}
    clear_canvas(page)
    if case["id"] in UPSCALE_SLOT:
        return run_upscale(page, case, names, index)
    # 双击落点必须落在空白处：压在上一条节点上建菜单就不出现。
    # 用右移为主、下移为辅的斜线，每个落点都比前一个更靠右下，永不复用坐标。
    # x 从 560 起避开左栏（宽约 260），视口 1600×1000；视频卡高，行距给足 320。
    spot = (560.0 + (index % 4) * 260.0, 300.0 + (index // 4) * 320.0)
    try:
        nid = ui.add_node(page, node_kind(case), spot)
        picked = ui.pick_model(page, case["id"])
        # 先写提示词再上传：上传会抢焦点，之后 textarea.nd-prompt 就找不到了。
        if page.eval("!!document.querySelector('textarea.nd-prompt')"):
            ui.type_text(page, "textarea.nd-prompt", prompt_of(case))
        files = files_of(case, names)
        for one in files:
            # 每次上传后焦点会落到新建的素材节点上；下一次上传前必须点回生成节点，
            # 否则第二张图/驱动音会挂到素材节点而不是生成节点（lipsync 缺 drive_audio、
            # edit 缺 425 槽就是这个原因）。
            ui.click(page, '.h3-node[data-id="%s"]' % nid, settle=0.4)
            ui.upload(page, [one])
        if files:
            ui.click(page, '.h3-node[data-id="%s"]' % nid, settle=0.6)
            page.wait_for('!!document.querySelector(\'[data-nd="run"]\')', timeout=12)
        base = ui.node_snapshot(page, nid)
        ui.click(page, '[data-nd="run"]', settle=0.5)
        got = ui.wait_result(page, nid, base, timeout_of(case))
        if not got.get("ok"):
            row.update({"ok": False, "detail": got.get("error"), "picked": picked,
                        "seconds": round(time.time() - started)})
            return row
        row.update(verify(page, got, row["expect"]))
        row.update({"picked": picked, "file_ms": got.get("ms"),
                    "seconds": round(time.time() - started),
                    "files": [p.name for p in files]})
        return row
    except Exception as exc:  # noqa: BLE001 - 单条失败不中断整轮
        row.update({"ok": False, "detail": "%s: %s" % (type(exc).__name__, exc),
                    "seconds": round(time.time() - started)})
        return row


# ------------------------------------------------------------------ 主流程

def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="CDP 内置生图/生视频全量功能测试")
    ap.add_argument("--only", action="append", default=[], help="只跑指定 id（可重复）")
    ap.add_argument("--quick", action="store_true", help="只跑 4 条代表")
    args = ap.parse_args(argv)

    cases = built_cases()
    if args.only:
        cases = [c for c in cases if c["id"] in args.only]
    elif args.quick:
        cases = [c for c in cases if c["id"] in QUICK_IDS]
    if not cases:
        raise SystemExit("没有匹配的内置工作流")

    names = live.seed_materials()
    live.harvest_videos([], names)
    missing = [t for t in ("@IMG", "@DRV", "@CTX") if not names.get(t)]
    if missing:
        raise SystemExit("缺测试素材 %s；先跑一次 live_all_check.py" % missing)

    cid = ui.new_canvas("CDP 内置生成全量 " + time.strftime("%m-%d %H:%M"))
    outdir = ROOT / "data/tmp" / ("cdp-builtin-gen-" + time.strftime("%Y%m%d-%H%M%S"))
    outdir.mkdir(parents=True, exist_ok=True)
    print("画布：%s/h3/%s" % (BASE, cid))
    print("真浏览器 + 真 ComfyUI 跑 %d 条内置工作流……" % len(cases), flush=True)

    results: list[dict] = []
    with cdp.Browser.launch(headless=True) as browser:
        page = browser.new_page(viewport=(1600, 1000))
        page.goto("%s/h3/%s" % (BASE, cid))
        page.wait_for("!!window.__h3 && window.__h3.state", timeout=40)
        for i, case in enumerate(cases, 1):
            row = run_one(page, case, names, i - 1)
            results.append(row)
            flag = "SKIP" if row.get("skip") else ("OK  " if row.get("ok") else "FAIL")
            print("  [%d/%d] %s %s → %s（%ss）" % (
                i, len(cases), flag, case["id"],
                str(row.get("url") or row.get("detail"))[-52:], row.get("seconds")), flush=True)
        page.shot(str(outdir / "canvas.png"))

    skipped = sum(1 for r in results if r.get("skip"))
    failed = sum(1 for r in results if not r.get("ok") and not r.get("skip"))
    passed = sum(1 for r in results if r.get("ok"))
    report = {"started": time.strftime("%Y-%m-%d %H:%M:%S"), "canvas": cid,
              "base": BASE, "total": len(results), "passed": passed,
              "failed": failed, "skipped": skipped, "results": results}
    (outdir / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2),
                                        encoding="utf-8")
    lines = ["# CDP 内置生成全量功能测试", "", "- 画布：%s/h3/%s" % (BASE, cid),
             "- 结果：%d 通过 / %d 失败 / %d 跳过（共 %d）" % (passed, failed, skipped, len(results)), ""]
    for r in results:
        mark = "SKIP" if r.get("skip") else ("OK" if r.get("ok") else "FAIL")
        lines.append("- %s %s — %s" % (mark, r["id"],
                                      r.get("url") or r.get("detail") or ""))
    (outdir / "report.md").write_text("\n".join(lines), encoding="utf-8")
    print("\n%d 通过 / %d 失败 / %d 跳过；报告 %s" % (
        passed, failed, skipped, outdir / "report.md"))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
