# -*- coding: utf-8 -*-
"""CDP 真浏览器跑一次「全流程」并生成可复核的测试报告。

为什么要这个脚本
----------------
已有的 cdp_*.py 都是单点探针（生图四入口、右键菜单、流水线面板…），各自起浏览器、各自跑，
没有一张报告能回答「用户从首页走到产物，中间哪一步断了」。本脚本把它们串起来：

  1. 所有页面可达、无 JS 异常（静态骨架）
  2. 首页 → 画布列表 → 新建画布（真点击/真接口）
  3. 画布建节点：工具栏按钮 + 双击菜单两条路
  4. 新节点的默认模型必须是目录默认（不写死已下架 id）
  5. 参数弹层：比例 / 清晰度 / 数量三个胶囊真改节点
  6. 生成：模型菜单选模型 → 提交 → 假执行层出真 PNG → 落节点
  7. 保存 → 刷新 → 节点与参数还在（持久化）
  8. 导入导出 / 设置关于 / 主题：各页面接口与 DOM 活着

**隔离**：临时 SIMPLE_HOME + 随机端口；生成走假执行层（写真 PNG，不连 ComfyUI、不计费）。
不碰用户画布 / 用户数据目录。截图与报告写到 `data/tmp/cdp-full-flow-<ts>/`。

用法：
    ./.venv/Scripts/python.exe scripts/cdp_full_flow.py
    ./.venv/Scripts/python.exe scripts/cdp_full_flow.py --headed
退出码：0 全过；1 有 FAIL；2 环境起不来。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import socket
import struct
import sys
import tempfile
import threading
import time
import zlib
from pathlib import Path
from types import SimpleNamespace
from urllib import error as urlerror
from urllib import request as urlrequest

ROOT = Path(__file__).resolve().parent.parent
for _p in (ROOT, ROOT / "scripts"):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))

import cdp  # noqa: E402

PAGES = [
    ("首页", "/"), ("首页别名", "/home"), ("画布列表", "/canvases"),
    ("资产库", "/assets-library"), ("工作流中心", "/workflow-hub"),
    ("模型", "/models"), ("设置", "/settings"), ("插件", "/plugins"),
    ("工作流交换", "/workflow-exchange"), ("参数面板", "/param-panel"),
    ("模型应用", "/model-app"), ("应用", "/apps"), ("渠道", "/channels"),
    ("Comfy 简易", "/comfy-simple"), ("模型厂商", "/model-providers"),
    ("流水线", "/pipelines"), ("任务", "/tasks"), ("系统通知", "/messages"),
    ("插件根目录", "/plugin-roots"),
]
# hardcode-ok: 探针页面清单本身就是被测对象，不是产品配置。

OUTPUTS: list[str] = []
SHOTS: list[dict] = []


# ---------------------------------------------------------------- 证据与断言

class Report:
    def __init__(self, outdir: Path):
        self.outdir = outdir
        self.rows: list[dict] = []

    def check(self, group: str, name: str, ok, detail="", shot: Path | None = None):
        row = {"group": group, "name": name, "ok": bool(ok),
               "detail": str(detail)[:600], "shot": str(shot) if shot else ""}
        self.rows.append(row)
        mark = "PASS" if ok else "FAIL"
        print(f"  [{mark}] {group} · {name}" + (f" | {str(detail)[:120]}" if detail else ""),
              flush=True)
        return bool(ok)

    def skip(self, group: str, name: str, why: str):
        self.rows.append({"group": group, "name": name, "ok": None,
                          "detail": why, "shot": ""})
        print(f"  [SKIP] {group} · {name} | {why}", flush=True)

    @property
    def failed(self) -> int:
        return sum(1 for r in self.rows if r["ok"] is False)


def api(base: str, path: str, payload: dict | None = None, method: str = "") -> dict:
    data = json.dumps(payload or {}).encode("utf-8") if payload is not None else None
    req = urlrequest.Request(base + path, data=data, method=method or ("POST" if data else "GET"),
                             headers={"Content-Type": "application/json"})
    with urlrequest.urlopen(req, timeout=20) as resp:
        return json.loads(resp.read().decode("utf-8"))


def shot(page, outdir: Path, name: str) -> Path:
    target = outdir / (name + ".png")
    try:
        return Path(page.shot(str(target)))
    except Exception as exc:                       # noqa: BLE001 - 截图失败不该中断流程
        print(f"    [warn] 截图失败 {name}: {exc}", flush=True)
        return target


def ratio_number(text) -> float:
    """`16:9 (Widescreen)` → 1.777；读不出来返回 0。"""
    hit = re.search(r"(\d+(?:\.\d+)?)\s*[:：]\s*(\d+(?:\.\d+)?)", str(text or ""))
    if not hit:
        return 0.0
    denominator = float(hit.group(2))
    return float(hit.group(1)) / denominator if denominator else 0.0


def click(page, selector: str) -> bool:
    return bool(page.eval("(()=>{const e=document.querySelector(" + json.dumps(selector)
                          + "); if(!e) return false; e.click(); return true;})()"))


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
    raise RuntimeError("隔离服务没起来")


def _png(width: int, height: int, seed: int) -> bytes:
    rows = []
    for y in range(height):
        row = bytearray([0])
        for x in range(width):
            row += bytes(((seed * 53 + x * 200 // width) % 256,
                          (seed * 31 + y * 160 // height) % 256,
                          (seed * 17 + (x + y) * 90 // (width + height)) % 256))
        rows.append(bytes(row))
    raw = b"".join(rows)

    def chunk(tag: bytes, data: bytes) -> bytes:
        return (struct.pack(">I", len(data)) + tag + data
                + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF))

    return (b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b""))


def install_fake_executor(output_dir: Path) -> None:
    """只换两件事：submit 记 payload、get 立刻成功；其余全真。"""
    from app import config, gen_api, tasks

    config.OUTPUT_DIR = output_dir
    output_dir.mkdir(parents=True, exist_ok=True)
    for i in range(3):
        (output_dir / f"cdp-flow-{i}.png").write_bytes(_png(640, 360, i + 1))
    urls = ["/assets/output/cdp-flow-%d.png" % i for i in range(3)]
    OUTPUTS[:] = urls

    table: dict[str, dict] = {}
    counter = {"n": 0}

    def fake_submit(payload: dict) -> dict:
        counter["n"] += 1
        tid = f"cdp-flow-task-{counter['n']}"
        SHOTS.append(json.loads(json.dumps(payload, default=str)))
        params = payload.get("params") or {}
        raw = params.get("batch_size", params.get("n", 1))
        try:
            want = max(1, min(int(raw), len(urls)))
        except (TypeError, ValueError):
            want = 1
        table[tid] = {
            "id": tid, "task_id": tid, "status": "succeeded", "prompt_id": tid,
            "model_id": payload.get("model_id", ""), "created_at": time.time(),
            "updated_at": time.time(), "finished_at": time.time(), "error": "",
            "events": [], "result": {"items": [
                {"url": u, "kind": "image", "name": f"out-{i}"}
                for i, u in enumerate(urls[:want])]}}
        return {"task_id": tid, "status": "queued"}

    gen_api.submit = fake_submit
    tasks.get = lambda tid: table.get(tid)


# ---------------------------------------------------------------- 场景

def scan_pages(browser, base: str, report: Report, outdir: Path) -> None:
    group = "页面可达"
    page = browser.new_page()
    for name, path in PAGES:
        before_e = len(browser.console_errors)
        before_x = len(browser.exceptions)
        try:
            page.goto(base + path)
            page.wait_for("document.readyState === 'complete'", timeout=25)
            time.sleep(0.2)
            info = page.eval("""(() => ({
              title: document.title || '',
              text: (document.body.innerText || '').replace(/\\s+/g,' ').trim().slice(0,80),
              scripts: document.querySelectorAll('script[src]').length
            }))()""")
            errs = browser.console_errors[before_e:]
            exs = browser.exceptions[before_x:]
            bad = [e for e in errs if "favicon" not in e.lower()]
            ok = bool(info.get("title")) and len(info.get("text") or "") >= 4 and not bad and not exs
            detail = f"title={info.get('title')!r} text={info.get('text')!r}"
            if bad or exs:
                detail += f" errors={bad[:2]} exceptions={exs[:2]}"
            report.check(group, f"{name} {path}", ok, detail)
        except Exception as exc:                   # noqa: BLE001 - 一页挂了不阻断其他页
            report.check(group, f"{name} {path}", False, repr(exc)[:300])
    report.check(group, "页面扫描完成", True, f"{len(PAGES)} 页",
                 shot(page, outdir, "01-pages-last"))
    page.close()


def canvas_flow(browser, base: str, report: Report, outdir: Path) -> str:
    group = "画布全流程"
    page = browser.new_page(viewport=(1480, 940))
    page.send("Network.enable")

    # 首页 → 新建画布（真接口）
    page.goto(base + "/")
    page.wait_for("document.readyState === 'complete'", timeout=25)
    report.check(group, "首页打开", bool(page.eval("document.title")), page.eval("document.title"))

    cid = page.eval(
        "fetch('/api/canvases',{method:'POST',headers:{'Content-Type':'application/json'},"
        "body:JSON.stringify({title:'CDP 全流程探针',kind:'h3'})})"
        ".then(r=>r.json()).then(d=>(d.canvas&&d.canvas.id)||'')")
    if not report.check(group, "新建画布", bool(cid), cid):
        page.close()
        return ""

    before_e = len(browser.console_errors)
    page.goto(f"{base}/h3/{cid}")
    page.wait_for("!!(window.__h3 && window.__h3.state && window.__h3.state.canvas)",
                  timeout=45, what="画布没加载")
    report.check(group, "画布加载", True, cid)

    # 工具栏「生成图片」真点击
    clicked = click(page, '.h3-empty [data-act="add-imagegen"]')
    if not clicked:
        clicked = click(page, '.h3-nav[data-act="add-imagegen"]')
    page.wait_for("(window.__h3.state.nodes||[]).length >= 1", timeout=20)
    snap = page.eval("(()=>{const n=window.__h3.state.nodes.slice(-1)[0]||{};"
                     "return {type:n.type,model:n.imageModel||'',wf:n.workflow||'',"
                     "ar:n.aspectRatio||'',long:n.imgLong||0};})()")
    report.check(group, "工具栏建图片节点", clicked and snap.get("type") in ("image", "image-gen"),
                 snap)
    # 默认模型：问画布自己的 __h3，不写死 id
    expected = page.eval("(()=>{const h=window.__h3;return (h.defaultImageModel&&h.defaultImageModel().key)||'';})()")
    report.check(group, "新节点默认模型=目录默认（不写死 krea2）",
                 bool(expected) and (not snap.get("model") or snap["model"] == expected),
                 f"expected={expected!r} node={snap.get('model')!r}")

    # 选中图片节点 → dock pill。注意：不直接改 state.nodes 数组去「删临时节点」——
    # 那会绕过 canvas_store，把 dock 的 host 引用弄丢，参数弹层就再也点不开了
    # （2026-12-01 CDP 全流程实测踩过）。双击建节点放到本场景最后，不再中途改数组。
    nid = page.eval("(window.__h3.state.nodes.slice(-1)[0]||{}).id||''")
    page.eval("(function(){const e=document.querySelector('.h3-node[data-id=" + json.dumps(nid)
              + "]'); if(e)e.click();})()")
    page.wait_for("!!document.querySelector('.nd-main[data-act=\"all\"]')", timeout=15)
    # 2026-12-11「合二为一」：模型名并进渠道 pill（data-act="channel"），
    # 原来的 model pill 只在「目录里没有」告警时单摆。这里读两颗的总文本+title。
    model_pill = page.eval("""(() => {const c=document.querySelector('.nd-nd[data-act="channel"]')||{};
      const m=document.querySelector('.nd-nd[data-act="model"]')||{};
      return ((c.textContent||'')+' '+(c.title||'')+' '+(m.textContent||'')+' '+(m.title||''));})()""")
    report.check(group, "底栏模型 pill 不显示已下架 krea2",
                 "krea2" not in model_pill.lower() and "下架" not in model_pill,
                 model_pill[:160])

    # 老画布 stale 绑定的**写入**不在这里做：后面「模型菜单选模型」会点 items[0]
    # 把 imageModel 覆盖回正常值，krea2 活不到保存。写入挪到生成场景之后、
    # 保存之前（下方 ~400 行处），断言在刷新+双击建节点之后。

    # 参数弹层三胶囊。先确保它没开着（点击是 toggle，开着时再点会关掉）：
    # 用户路径里「选中节点 → 点汇总 pill」总是从关闭态开始，探针也照这个来。
    page.eval("(function(){document.querySelectorAll('.nd-param-pop').forEach(e=>e.hidden=true);})()")
    clicked_pill = click(page, '.nd-main[data-act="all"]')
    try:
        page.wait_for("!!document.querySelector('.nd-pop-all [data-aspect]')", timeout=12)
    except Exception as exc:                       # noqa: BLE001
        diag = page.eval("""(() => ({pill:!!document.querySelector('.nd-main[data-act=\"all\"]'),
          pops:[...document.querySelectorAll('.nd-param-pop')].map(e=>e.className+':'+(e.hidden?'hidden':'shown')),
          host:!!(window.__nd&&window.__nd.ndState&&window.__nd.ndState.host),
          nodes:window.__h3.state.nodes.length}))()""")
        raise AssertionError(f"参数弹层没弹出：{diag}") from exc
    report.check(group, "参数汇总 pill 可点", clicked_pill, "已打开")
    opts = page.eval("""(() => ({
      aspects:[...document.querySelectorAll('.nd-pop-all [data-aspect]')].map(b=>b.dataset.aspect),
      longs:[...document.querySelectorAll('.nd-pop-all [data-long]')].map(b=>b.dataset.long),
      counts:[...document.querySelectorAll('.nd-pop-all [data-count]')].map(b=>b.dataset.count)
    }))()""")
    report.check(group, "参数弹层三胶囊渲染",
                 bool(opts["aspects"]) and bool(opts["longs"]) and bool(opts["counts"]), opts)

    # 真点比例：必须选一个**与当前不同**的。以前挑第一个非「原图」项，
    # 默认恰好就是 16:9 → 点了等于没点，「比例胶囊写回节点」是假绿。
    current_ar = page.eval("(window.__h3.state.nodes.slice(-1)[0]||{}).aspectRatio||''")
    target_ar = next((a for a in opts["aspects"]
                      if a and a != "原图" and a != current_ar), "")
    expected_d = page.eval(
        "(()=>{const h=window.__h3;const n=h.state.nodes.slice(-1)[0]||{};"
        "return h.imgDims(" + json.dumps(target_ar) + ", n.imgLong);})()") if target_ar else {}
    if target_ar:
        page.eval("(()=>{const b=[...document.querySelectorAll('.nd-pop-all [data-aspect]')]"
                  ".find(x=>x.dataset.aspect===" + json.dumps(target_ar) + "); if(b)b.click();})()")
    time.sleep(0.25)
    node_ar = page.eval("(window.__h3.state.nodes.slice(-1)[0]||{}).aspectRatio||''")
    report.check(group, "比例胶囊写回节点", bool(target_ar) and node_ar == target_ar,
                 f"clicked={target_ar!r} node={node_ar!r}")

    target_count = next((c for c in opts["counts"] if c == "2"), opts["counts"][-1:] or ["1"])[0]
    # 参数卡是「选完就收」：点完比例，卡会收起；跟真实用户一样先点「生成数量」pill 再点档位。
    page.eval("(()=>{if(document.querySelector('.nd-pop-all [data-count]'))return;"
              "const p=document.querySelector('.nd-nd[data-act=\"all\"][data-ndgrp=\"count\"]');"
              "if(p)p.click();})()")
    time.sleep(0.3)
    page.eval("(()=>{const b=[...document.querySelectorAll('.nd-pop-all [data-count]')]"
              ".find(x=>x.dataset.count===" + json.dumps(target_count) + "); if(b)b.click();})()")
    time.sleep(0.25)
    node_count = page.eval("(window.__h3.state.nodes.slice(-1)[0]||{}).imgCount||1")
    report.check(group, "数量胶囊写回节点", str(node_count) == str(target_count),
                 f"clicked={target_count!r} node={node_count!r}")

    # 模型入口（2026-12-11「合二为一」）：模型名并进渠道 pill，换模型走渠道弹层
    # 里的模型卡网格。从渠道 pill 打开，真选一张本地卡，断言写回节点。
    menu_opened = page.eval("(()=>{const e=document.querySelector('.nd-nd[data-act=\"channel\"]');"
                            "if(!e)return false;e.click();return true;})()")
    time.sleep(0.5)
    # 弹层默认停在节点当前那一档；本地 / 外部 / 浏览器三档的卡都带 data-extmodel。
    # 若首帧不是 ComfyUI 档，显式切过去（内置模板在这一档，选中后写 imageModel）。
    page.eval("(()=>{const b=document.querySelector('.nd-param-pop [data-vendor=\"comfyui\"]');"
              "if(b && !b.classList.contains('on'))b.click();})()")
    time.sleep(0.3)
    items = page.eval("""(() => [...document.querySelectorAll('.nd-param-pop .ndch-card[data-extmodel]')]
      .filter(b=>b.dataset.extmodel && !b.classList.contains('on'))
      .map(b=>({id:b.dataset.extmodel,text:(b.textContent||'').trim().slice(0,60)}))
      .slice(0,12))()""")
    report.check(group, "模型菜单打开并列模型", menu_opened and bool(items),
                 f"items={len(items)} {items[:3]}")
    pick = items[0]["id"] if items else ""
    if pick:
        page.eval("(()=>{const b=[...document.querySelectorAll('.nd-param-pop .ndch-card[data-extmodel]')]"
                  ".find(x=>x.dataset.extmodel===" + json.dumps(pick) + ");if(b)b.click();})()")
        time.sleep(0.5)
    picked = page.eval("(()=>{const n=window.__h3.state.nodes.slice(-1)[0]||{};"
                       "return {model:n.imageModel||'',wf:n.workflow||'',cm:(n.customModel||{}).id||''};})()")
    report.check(group, "菜单选模型写回节点", bool(pick) and bool(picked["model"] or picked["wf"] or picked["cm"]),
                 f"pick={pick!r} node={picked}")

    # 生成：点 dock 生成按钮，等产物落节点
    page.eval("(function(){const h=window.__h3;const n=h.state.nodes.slice(-1)[0];"
              "if(n)n.prompt='CDP 全流程：雨后街巷，暖黄路灯';h.render&&h.render();})()")
    time.sleep(0.3)
    before = len(SHOTS)
    clicked_run = click(page, '[data-nd="run"]')
    deadline = time.time() + 60
    imgs = 0
    while time.time() < deadline:
        imgs = page.eval("((window.__h3.state.nodes.slice(-1)[0]||{}).images||[]).filter(Boolean).length")
        if imgs >= 1:
            break
        time.sleep(0.6)
    # 画布提交走旧契约：模板名塞在 `type` 里，没有 model_id（见 gen_api.submit 注释）。
    # 断言「有提交且能认出是这次的模板」，别按应用页的窄接口字段去要求画布。
    payload = next((p for p in SHOTS[before:]
                    if isinstance(p, dict) and (p.get("type") or p.get("workflow_json"))), None)
    report.check(group, "点生成并提交 payload", clicked_run and bool(payload),
                 f"type={(payload or {}).get('type')!r} keys={sorted((payload or {}).keys())[:8]}")
    # 载荷留档：比例/清晰度这类问题不能只断言「有提交」，要能回看真实-body。
    (outdir / "generation-payloads.json").write_text(
        json.dumps(SHOTS[before:], ensure_ascii=False, indent=2), encoding="utf-8")
    # 比例「写回节点」还不够：要看它真进了提交载荷与工作流参数。
    # 画布默认工具用 aspect_ratio 枚举，别的工具可能直接写 width/height ——
    # 两种口径都认，但必须有一种与刚才点的胶囊对得上。
    filled = (payload or {}).get("filled") or {}
    params_text = json.dumps((payload or {}).get("params") or {}, ensure_ascii=False)
    expected_ratio = (float(expected_d["w"]) / float(expected_d["h"])) if expected_d else 0.0
    got_text = str(filled.get("aspect_ratio") or "")
    got_ratio = ratio_number(got_text)
    ar_in_payload = bool(expected_ratio) and (
        (got_ratio and abs(got_ratio - expected_ratio) / expected_ratio < 0.06
         and got_text in params_text)
        or (int(filled.get("width") or 0) == int(expected_d.get("w") or -1)
            and int(filled.get("height") or 0) == int(expected_d.get("h") or -1)))
    report.check(group, "比例胶囊改动进入生成载荷", ar_in_payload,
                 f"点击={target_ar!r} 期望={expected_d} 载荷 aspect={got_text!r} "
                 f"w/h={filled.get('width')}/{filled.get('height')}")
    count_in_payload = (not target_count
                        or str(filled.get("batch_size", "")) == str(target_count))
    report.check(group, "数量胶囊改动进入生成载荷", count_in_payload,
                 f"点击={target_count!r} 载荷 batch_size={filled.get('batch_size')!r}")
    report.check(group, "产物落回节点", imgs >= 1, f"images={imgs}")
    page.shot(str(outdir / "02-canvas-result.png"))

    # 老画布 stale 绑定：生成场景跑完、所有场景都不再碰这个节点的 imageModel 之后，
    # 写入一个目录里没有的 id（模拟老画布），随保存持久化。刷新后 pill 要标注
    # 「（目录里没有）」并挂红色样式 —— 不能只写裸 id，那看起来就像「这个版本
    # 默认还是 krea2」（2026-12-01 用户在 0.2.42-dev.1 上再次截图问的就是这个）。
    page.eval("""(function(){
      const h=window.__h3; const n=h.state.nodes.slice(-1)[0];
      /* hardcode-ok: 探针故意写入一个目录里没有的 id，模拟老画布的 stale 绑定 */
      n.imageModel='krea2'; h.render && h.render();
    })()""")
    time.sleep(0.3)

    # 保存 → 刷新 → 持久化
    page.eval("(function(){const b=document.querySelector('.h3-top [data-act=\"save\"]');if(b)b.click();})()")
    time.sleep(0.8)
    page.goto(f"{base}/h3/{cid}")
    page.wait_for("!!(window.__h3 && window.__h3.state && window.__h3.state.canvas)", timeout=45)
    restored = page.eval("(()=>{const n=(window.__h3.state.nodes||[]).slice(-1)[0]||{};"
                         "return {count:(window.__h3.state.nodes||[]).length,ar:n.aspectRatio||'',"
                         "imgs:(n.images||[]).length,prompt:(n.prompt||'').slice(0,40)};})()")
    report.check(group, "保存后刷新仍保留节点与参数",
                 restored["count"] >= 1 and restored["ar"] == node_ar and "CDP 全流程" in restored["prompt"],
                 restored)
    page.shot(str(outdir / "03-canvas-restored.png"))

    # 双击建节点第二条路（放在最后：它会在画布上多留一个提示词节点，
    # 但那是隔离环境里的临时画布，不碰用户数据）
    nodes_before_dbl = page.eval("(window.__h3.state.nodes||[]).length")
    page.eval("(function(){const b=document.getElementById('board');"
              "const r=b.getBoundingClientRect();"
              "for(const t of ['dblclick','mousedown','mouseup','click']){"
              "b.dispatchEvent(new MouseEvent(t,{bubbles:true,clientX:r.left+760,clientY:r.top+520,"
              "view:window}));}})()")
    time.sleep(0.4)
    has_menu = page.eval("!!document.querySelector('.h3-createmenu [data-new]')")
    if has_menu:
        click(page, '.h3-createmenu [data-new="prompt"]')
        time.sleep(0.4)
    nodes_after = page.eval("(window.__h3.state.nodes||[]).length")
    report.check(group, "双击菜单建节点", has_menu and nodes_after > nodes_before_dbl,
                 f"menu={has_menu} nodes={nodes_before_dbl}->{nodes_after}")

    # stale 断言放在最后（前面 h.render() 会重建节点 DOM、弄丢 dock host，
    # 参数弹层与生成场景都已跑完，不再受影响）。
    # 2026-12-02 修正：以前把「点击节点 + 读 pill」塞进同一个同步 eval，dock 是
    # 异步渲染的，读的瞬间 pill 还没挂上，读到空串 → 假红。拆成点击 → 轮询等待 →
    # 读 pill 三步；定位也改成按 imageModel==='krea2'（按 type 找会撞上素材节点）。
    stale_target = page.eval("""(function(){
      const ns=(window.__h3.state.nodes||[]);
      const n=ns.find(x=>x.imageModel==='krea2') || null;
      const host=n && document.querySelector('.h3-node[data-id="'+n.id+'"]');
      if(host) host.click();
      return n ? n.id : '';
    })()""")
    stale_pill = ""
    try:
        page.wait_for(
            "/目录里没有/.test((document.querySelector('.nd-nd[data-act=\"model\"]')||{}).textContent||'')",
            timeout=8)
        stale_pill = page.eval("(document.querySelector('.nd-nd[data-act=\"model\"]')||{}).textContent||''")
    except Exception:
        pass
    stale_cls = page.eval("(()=>{const e=document.querySelector('.nd-nd.nd-stale');return e?e.className:'';})()")
    report.check(group, "stale 绑定 pill 标注「目录里没有」",
                 bool(stale_target) and "目录里没有" in stale_pill and "nd-stale" in stale_cls,
                 f"target={stale_target!r} pill={stale_pill[:80]!r} class={stale_cls[:60]!r}")

    errs = [e for e in browser.console_errors[before_e:] if "favicon" not in e.lower()]
    report.check(group, "全流程无 JS 异常", not errs and not browser.exceptions[before_e:],
                 f"console={errs[:2]} exceptions={browser.exceptions[:2]}")
    page.close()
    return cid


def rest_flow(browser, base: str, cid: str, report: Report, outdir: Path) -> None:
    group = "周边能力"
    page = browser.new_page()
    page.goto(base + "/")
    page.wait_for("document.readyState === 'complete'", timeout=25)

    # 导出 / 导入（接口级，UI 的路径在 e2e 里已覆盖；这里证明隔离环境里能走通）
    try:
        exported = api(base, f"/api/canvases/{cid}/export")
        ok = isinstance(exported, dict) and bool(exported)
        report.check(group, "画布导出接口", ok, str(list(exported)[:6]) if ok else exported)
        imported = api(base, "/api/canvases/import", exported)
        new_id = ((imported or {}).get("canvas") or {}).get("id", "")
        report.check(group, "画布导入接口", bool(new_id), new_id)
    except Exception as exc:                       # noqa: BLE001
        report.check(group, "画布导出/导入接口", False, repr(exc)[:250])

    # 设置 → 关于：数据目录行 + 安装包区块
    page.goto(base + "/settings")
    page.wait_for("document.readyState === 'complete'", timeout=25)
    about = page.eval("!!window.__settingsModal")
    report.check(group, "设置页加载", about, f"settingsModal={about}")
    if about:
        page.eval("window.__settingsModal.open('about')")
        time.sleep(0.6)
        text = page.eval("(document.getElementById('smAbout')||{}).textContent||''")
        report.check(group, "关于含数据目录与静态版本戳",
                     "数据目录" in text and "静态版本戳" in text, text[:140])
        dist = page.eval("(document.getElementById('smDist')||{}).textContent||''")
        # 隔离 HOME 里 distribution.json 是仓库占位配置（没有 latest 版本），
        # 所以只验区块结构；「最新版本」由 cdp_dist_check.py 在真实配置上验。
        report.check(group, "关于含 Windows 安装包区块",
                     "安装包" in dist and "配置文件" in dist and "提取码" in dist,
                     dist[:160])

    # 主题：注册表活着、切换不抛异常
    themes = page.eval("(()=>{const r=window.__themeRegistry;return r&&r.THEMES?Object.keys(r.THEMES).length:0;})()")
    if themes:
        page.eval("(()=>{const r=window.__themeRegistry;const k=Object.keys(r.THEMES)[0];"
                  "try{r.apply(k);return true}catch(e){return false}})()")
    report.check(group, "主题注册表与切换", themes > 0, f"themes={themes}")

    # 任务中心 / 渠道 / 应用页接口
    for name, path in (("任务中心", "/api/task-center/tasks"), ("渠道", "/api/channels"),
                       ("应用", "/api/apps"), ("模型目录", "/api/gen/models")):
        try:
            raw = urlrequest.urlopen(base + path, timeout=15).read().decode("utf-8")
            report.check(group, f"{name} 接口", bool(raw), f"{len(raw)} bytes")
        except Exception as exc:                   # noqa: BLE001
            report.check(group, f"{name} 接口", False, repr(exc)[:200])
    page.shot(str(outdir / "04-settings.png"))
    page.close()


def mobile_pet_drag(page, report: Report) -> None:
    """移动端拖离底栏后，点击区域应贴合宠物本身。"""
    page.send("Emulation.setDeviceMetricsOverride", width=390, height=844, deviceScaleFactor=1, mobile=True)
    page.wait_for("innerWidth <= 420")
    x, y = page.eval("""(()=>{const r=document.querySelector('#uiPet').getBoundingClientRect();
        return [r.left+r.width/2,r.top+r.height/2]})()""")
    for event, px, py in (("mousePressed", x, y), ("mouseMoved", 170, 270), ("mouseReleased", 170, 270)):
        page.send("Input.dispatchMouseEvent", type=event, x=px, y=py, button="left",
                  buttons=0 if event == "mouseReleased" else 1, clickCount=1)
    page.wait_for("document.querySelector('#uiPet').dataset.petPos === '1'")
    size = page.eval("""(()=>{const r=document.querySelector('#uiPet').getBoundingClientRect();
        return [r.width,r.height]})()""")
    report.check("萌宠", "手机拖动后点击区域与形象等大", size[0] > 0 and abs(size[0] - size[1]) < 1, str(size))
    page.eval("document.querySelector('#uiPet').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true}))")
    page.wait_for("document.querySelector('#uiPetCtxMenu')?.offsetHeight > 0")
    visible = page.eval("""(()=>{
        const p=document.querySelector('#uiPet').getBoundingClientRect();
        const m=document.querySelector('#uiPetCtxMenu').getBoundingClientRect();
        return (m.top>=p.bottom || m.bottom<=p.top || m.left>=p.right || m.right<=p.left)
            && m.left>=0 && m.top>=0 && m.bottom<=innerHeight && m.right<=innerWidth;
    })()""")
    report.check("萌宠", "手机换装菜单不盖住宠物", visible, str(visible))


def pet_series_flow(browser, base: str, report: Report, outdir: Path) -> None:
    """用隔离浏览器实际切换形象，核对缩略图、绘制内容、低动效表情和跨页保存。"""
    page = browser.new_page(viewport=(1280, 720))
    group = "萌宠"
    try:
        page.goto(base + "/")
        page.wait_for("!!document.querySelector('#uiPetKind') && !!window.TingyinPet")
        page.send("Emulation.setEmulatedMedia", media="screen",
                  features=[{"name": "prefers-reduced-motion", "value": "reduce"}])
        # 隔离页面模拟持续生成中的卡片，换装跨多个分组，不能依赖重新创建节点。
        page.eval("""document.body.insertAdjacentHTML('beforeend',
          '<section hidden id="petFixture" class="h3-node running"><div class="h3-card">'+
          '<div class="h3-media"></div></div></section>')""")
        page.eval("document.querySelector('#uiPet').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true}))")
        for tab in ("soft", "toy", "anime"):
            click(page, f'[data-pctx-tab="{tab}"]')
            page.wait_for("Array.from(document.querySelectorAll('[data-portrait]'))"
                          ".filter(i=>i.naturalWidth>0).length>=6", timeout=6)
            counts = page.eval("""(async()=>{
              const items=document.querySelectorAll('[data-portrait]'), icons=new Set(), poses=new Set();
              let changed=0, matches=0;
              for(const img of items){
                icons.add(img.src);
                img.closest('button').click();
                await new Promise(resolve=>requestAnimationFrame(resolve));
                const canvas=document.querySelector('#uiPet canvas.pet-series');
                if(!canvas || canvas.dataset.kind!==img.dataset.portrait) continue;
                if(document.querySelector('#uiPetKind').value===img.dataset.portrait) matches++;
                const idle=canvas.toDataURL();
                poses.add(idle);
                TingyinPet.setState('sleep');
                if(canvas.toDataURL()!==idle) changed++;
                TingyinPet.setState('idle');
              }
              return [items.length,icons.size,poses.size,matches,changed];
            })()""")
            report.check(group, f"{tab} 形象、缩略图、设置与闭眼表情",
                         counts[0] >= 6 and len(set(counts)) == 1, str(counts))
            page.wait_for("""(()=>{
              const selected=document.querySelector('[data-pctx-kind][aria-pressed=true] img');
              return selected && ['.tc-pet-peek','.ui-gen-pet'].every(s=>
                document.querySelector('#petFixture '+s+' img')?.src===selected.src);
            })()""", timeout=4, what="生成中的宠物与菜单同步")
            page.shot(str(outdir / f"pet-{tab}.png"))
        kind = page.eval("document.querySelector('#uiPetKind').value")
        page.goto(base + "/canvases")
        page.wait_for("(()=>{const c=document.querySelector('#uiPet canvas.pet-series');"
                      "return c && c.getContext('2d').getImageData(c.width/2,c.height/2,1,1).data[3]>0})()", timeout=6)
        restored = page.eval("document.querySelector('#uiPet canvas.pet-series').dataset.kind")
        report.check(group, "跨页恢复当前形象", restored == kind, restored)
        mobile_pet_drag(page, report)
    except Exception as exc:  # 保留其他流程的验收报告
        report.check(group, "形象切换", False, repr(exc)[:250])
    finally:
        page.close()


def write_report(report: Report, outdir: Path, base: str, version: str, started: str) -> Path:
    ok = sum(1 for r in report.rows if r["ok"] is True)
    fail = sum(1 for r in report.rows if r["ok"] is False)
    skip = sum(1 for r in report.rows if r["ok"] is None)
    data = {"started": started, "version": version, "base": base,
            "summary": {"total": len(report.rows), "pass": ok, "fail": fail, "skip": skip},
            "rows": report.rows}
    (outdir / "report.json").write_text(json.dumps(data, ensure_ascii=False, indent=2),
                                        encoding="utf-8")
    lines = [f"# CDP 全流程测试报告", "",
             f"- 时间：{started}", f"- 版本：{version}", f"- 环境：隔离 HOME + 随机端口 {base}",
             f"- 结果：**PASS {ok} / FAIL {fail} / SKIP {skip}**（共 {len(report.rows)} 项）", "",
             "## 逐项结果", "", "| 分组 | 检查项 | 结果 | 证据 |", "|---|---|---|---|"]
    for row in report.rows:
        mark = "✅" if row["ok"] is True else ("❌" if row["ok"] is False else "⏭")
        detail = row["detail"].replace("|", "\\|").replace("\n", " ")
        lines.append(f"| {row['group']} | {row['name']} | {mark} | {detail} |")
    lines += ["", "## 失败项", ""]
    bad = [r for r in report.rows if r["ok"] is False]
    lines += [f"- **{r['group']} · {r['name']}**：{r['detail']}" for r in bad] or ["（无）"]
    lines += ["", "## 说明", "",
              "- 生成层用假执行器（写真 PNG），不连真 ComfyUI；真权重/真模板由 `live_comfy_check.py` 覆盖。",
              "- 每次跑都是临时 HOME + 临时画布，不碰用户画布；截图见本目录。", ""]
    md = outdir / "report.md"
    md.write_text("\n".join(lines), encoding="utf-8")
    return md


# ---------------------------------------------------------------- 入口

def main() -> int:
    ap = argparse.ArgumentParser(description="CDP 全流程真浏览器测试 + 报告")
    ap.add_argument("--headed", action="store_true")
    ap.add_argument("--out", default="")
    args = ap.parse_args()

    started = time.strftime("%Y-%m-%d %H:%M:%S")
    outdir = Path(args.out) if args.out else ROOT / "data" / "tmp" / ("cdp-full-flow-" + time.strftime("%Y%m%d-%H%M%S"))
    outdir.mkdir(parents=True, exist_ok=True)
    print(f"证据目录：{outdir}", flush=True)

    home = tempfile.mkdtemp(prefix="cdp-full-home-")
    os.environ["SIMPLE_HOME"] = home
    os.environ["SIMPLE_PORT"] = "0"
    try:
        install_fake_executor(outdir / "output")
        port = free_port()
        server = start_server(port)
        base = f"http://{cdp.LOOPBACK}:{port}"
        from app import __version__
        report = Report(outdir)
        try:
            with cdp.Browser.launch(headless=not args.headed) as browser:
                scan_pages(browser, base, report, outdir)
                cid = canvas_flow(browser, base, report, outdir)
                if cid:
                    rest_flow(browser, base, cid, report, outdir)
                else:
                    report.skip("周边能力", "依赖画布", "建画布失败")
                pet_series_flow(browser, base, report, outdir)
        finally:
            server.should_exit = True
        md = write_report(report, outdir, base, __version__, started)
        print(f"\n报告：{md}", flush=True)
        print(f"汇总：PASS {sum(1 for r in report.rows if r['ok'] is True)} / "
              f"FAIL {report.failed} / SKIP {sum(1 for r in report.rows if r['ok'] is None)}",
              flush=True)
        return 1 if report.failed else 0
    except Exception as exc:                       # noqa: BLE001
        print(f"\n环境/流程异常：{exc!r}", flush=True)
        (outdir / "error.txt").write_text(repr(exc), encoding="utf-8")
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
