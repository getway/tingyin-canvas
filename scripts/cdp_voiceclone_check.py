# -*- coding: utf-8 -*-
"""音频克隆全链路 CDP 真跑测试。

链路：画布建 voice 节点 → 上游音频素材节点连线（参考音色）→ 填台词 →
runVoice（uploadToComfy → compose → canvas-comfy-tasks → 轮询）→ 出片落节点。
需要 8188 ComfyUI 在跑。报告写 data/tmp/kb-check/voiceclone-report.json。
"""
from __future__ import annotations

import json
import sys
import time
import urllib.request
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


def ev(page, expr):
    return page.eval(expr)


def wait_clean(page, timeout=3.0):
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            if page.eval("!window.__h3.state.dirty"):
                return True
        except Exception:
            pass
        time.sleep(0.15)
    return False


def main() -> int:
    # ---------- 0. 预检：ComfyUI 活着、参考音频可上传 ----------
    import urllib.error
    try:
        urllib.request.urlopen("http://127.0.0.1:8188/api/system_stats", timeout=5)
        comfy_ok = True
    except Exception:
        comfy_ok = False
    check("预检：ComfyUI(8188) 在跑", comfy_ok)
    if not comfy_ok:
        return 1

    ref_path = ROOT / "data" / "tmp" / "src_audio.wav"
    check("预检：参考音频存在（16s 人声）", ref_path.exists(), str(ref_path))

    with cdp.Browser.launch(headless=True) as browser:
        page = browser.new_page(viewport=(1480, 940))
        page.goto(f"{BASE}/h3/{CANVAS_ID}")
        page.wait_for("!!window.__h3 && window.__h3.state", timeout=30)
        page.wait_for("window.__h3.addVoiceNodeAt && window.__h3.state.nodes !== undefined", timeout=15)
        time.sleep(1.0)

        # ---------- 1. 清场：删掉旧节点（走 API 删，避免 undo 栈噪声）----------
        ev(page, """
(() => {
  const s = window.__h3.state;
  s.nodes = []; s.connections = []; s.selId=''; s.wireSel=''; s.panelId='';
  window.__h3.render && window.__h3.render();
})()
""")
        time.sleep(0.3)
        wait_clean(page)

        # ---------- 2. 建参考音频素材节点（走 /api/upload/ensure 真上传）----------
        import base64
        audio_b64 = base64.b64encode(ref_path.read_bytes()).decode()
        up = page.eval(f"""
(async () => {{
  const dataUrl = 'data:audio/wav;base64,{audio_b64}';
  const blob = await (await fetch(dataUrl)).blob();
  const fd = new FormData();
  fd.append('file', blob, 'kb-clone-ref.wav');
  const r = await fetch('/api/upload', {{ method: 'POST', body: fd }});
  if (!r.ok) return {{ error: r.status + ' ' + (await r.text()).slice(0, 120) }};
  return await r.json();
}})()
""", await_promise=True)
        check("上传参考音频到服务", not up.get("error"), json.dumps(up, ensure_ascii=False)[:160])
        f0 = (up.get("files") or [{}])[0]
        ref_url = (f0.get("url") or up.get("url") or up.get("path") or "")
        if not ref_url:
            print("上传返回结构：", json.dumps(up, ensure_ascii=False)[:400])
            return 1

        # 素材节点（kind: audio 走 upstreamMedia 的 audios 桶）
        ev(page, f"""
(() => {{
  const s = window.__h3.state;
  s.nodes.push({{
    id: 'kb-audio-ref', type: 'image', nodeKind: 'asset',
    x: 60, y: 60, w: 332, h: 168,
    images: [{{ url: {json.dumps(ref_url)}, kind: 'audio', name: 'kb-clone-ref.wav' }}],
    prompt: ''
  }});
  window.__h3.render && window.__h3.render();
}})()
""")
        time.sleep(0.3)

        # ---------- 3. 建 voice 节点并连线 ----------
        vn = ev(page, "(() => { const n = window.__h3.addVoiceNodeAt(520, 140); return n ? n.id : ''; })()")
        check("建音频生成节点（voice）", bool(vn), f"id={vn}")
        ev(page, """
(() => {
  const s = window.__h3.state;
  s.connections.push({ id: 'kb-clone-wire', from: 'kb-audio-ref', to: s.nodes[s.nodes.length-1].id });
  window.__h3.renderWires && window.__h3.renderWires();
})()
""")
        time.sleep(0.3)
        up_media = ev(page, f"window.__h3.upstreamMedia({json.dumps(vn)}).audios.length")
        check("上游参考音色接入（audios=1）", up_media == 1, f"audios={up_media}")

        # ---------- 4. 填台词 + 走用户路径触发生成 ----------
        LINE = "测试音色克隆链路，这一句由画布前端提交。"
        ev(page, f"""
(() => {{
  const s = window.__h3.state;
  const n = s.nodes.find(x => x.id === {json.dumps(vn)});
  n.prompt = {json.dumps(LINE)};
}})()
""")
        wait_clean(page)
        # 用户路径：真点节点 → openPanel → renderPanel 把基线 #runBtn.disabled
        # 刷成真实值（audios=1 → false）→ dock 接管。不能 eval 直接置 selId：
        # 那样 renderPanel 没跑，#runBtn.disabled 停在旧值 true，runHost 置完
        # panelId 同步转点 btn.click() 会被 disabled 原生吞掉——按钮点了没反应。
        ev(page, f"""
(() => {{
  const el = document.getElementById('n_' + {json.dumps(vn)});
  if (el) el.dispatchEvent(new MouseEvent('click', {{ bubbles: true, cancelable: true }}));
}})()
""")
        time.sleep(1.2)  # openPanel → dock 接管窗口
        host_check = ev(page, f"""
(() => {{
  const rb = document.getElementById('runBtn');
  return {{ selId: window.__h3.state.selId,
            ndHost: window.__nd ? window.__nd.host() : '(no __nd)',
            runBtnDisabled: rb ? rb.disabled : null,
            btn: (() => {{ const b = document.querySelector('.nd-dock [data-nd=run]'); return b ? {{hidden: b.hidden, disabled: b.disabled}} : null; }})(),
  }};
}})()
""")
        print("  [dbg] 点击前 host:", json.dumps(host_check), flush=True)
        btn_state = ev(page, """
(() => {
  const b = document.querySelector('.nd-dock [data-nd=run]');
  if (!b || b.hidden || b.disabled) return { ok: false };
  b.click();
  return { ok: true, label: (b.textContent || '').trim().slice(0, 20) };
})()
""")
        check("dock 生成按钮可点", btn_state.get("ok"), f"state={btn_state}")
        # running 态可能要等 compose/上传链路（>1.5s），轮询等
        t0 = time.time()
        running = False
        while time.time() - t0 < 15:
            running = ev(page, f"!!(window.__h3.state.running || {{}})[{json.dumps(vn)}]")
            if running:
                break
            time.sleep(0.5)
        toasts = ev(page, "JSON.stringify(window.__toasts || [])")
        check("触发生成（running 态）", running, f"toasts={toasts[:120]}")

        # ---------- 5. 等出片（最长 5 分钟）----------
        t0 = time.time()
        done, err = False, ""
        while time.time() - t0 < 300:
            st = ev(page, f"""
(() => {{
  const n = window.__h3.nodeById({json.dumps(vn)});
  return {{ status: n && n.runStatus, running: !!(window.__h3.state.running || {{}})[{json.dumps(vn)}],
            img: n && n.images && n.images[0] ? n.images[0] : null,
            runError: (n && n.runError) || '' }};
}})()
""")
            if st.get("img") and st.get("status") == "succeeded":
                done = True
                break
            if st.get("runError") or (st.get("status") == "error"):
                err = st.get("runError") or "runStatus=error"
                break
            if not st.get("running") and not done:
                # running 没了但没 succeeded——再给 1s 确认
                time.sleep(1.0)
                st2 = ev(page, f"window.__h3.nodeById({json.dumps(vn)}).runStatus")
                if st2 != "succeeded":
                    err = f"running 消失但 status={st2}"
                    break
            time.sleep(2.0)

        # ---------- 6. 验产物 ----------
        if done:
            final = ev(page, f"""
(() => {{
  const n = window.__h3.nodeById({json.dumps(vn)});
  return {{ img: n.images[0], hist: n.history.length,
            logs: (window.__h3.state.canvas.logs || []).filter(l => l.nodeType === 'voice').length }};
}})()
""")
            url = final["img"]["url"]
            check("出片：节点落产物", bool(url), f"url={url[:80]}")
            check("出片：历史版本入账", final["hist"] >= 1, f"history={final['hist']}")
            check("出片：运行日志入账", final["logs"] >= 1, f"voiceLogs={final['logs']}")
            # 服务端真有这个文件（静态资产路由不认 HEAD，用 GET 量）
            audio_url = url if url.startswith("http") else BASE + url
            try:
                with urllib.request.urlopen(audio_url, timeout=30) as resp:
                    size = len(resp.read())
                check("产物可下载（服务端存在）", size > 1000, f"{size} bytes, {audio_url[:90]}")
            except Exception as e:
                check("产物可下载（服务端存在）", False, str(e)[:120])
        else:
            check("出片：节点落产物", False, f"err={err[:200]}")

        page.shot(str(OUT / "voiceclone-final.png"))

    # ---------- 报告 ----------
    fails = [r for r in ROWS if not r["ok"]]
    print(f"\n===== 音频克隆全链路：{len(ROWS) - len(fails)}/{len(ROWS)} PASS =====")
    for r in fails:
        print(f"  FAIL {r['name']} | {r['detail']}")
    (OUT / "voiceclone-report.json").write_text(json.dumps(ROWS, ensure_ascii=False, indent=1), encoding="utf-8")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
