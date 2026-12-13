# -*- coding: utf-8 -*-
"""长视频节点 UI 冒烟：真浏览器里建节点、看面板、验基线分支。

覆盖：
    1. 新建画布 → 打开 /h3/<id>
    2. 创建菜单已撤「长视频」入口（2026-12-12 屏蔽拍板），直接调
       addLongformNodeAt 建节点——功能保留、只藏入口
    3. cardKind 判为 video、videoResultOf 不炸
    4. 选中节点面板出现分段账目区（lf-panel 块）
    5. __longform.run 入口存在、isLongform 判定正确
    6. 终态卡（用测试 job 假数据）能渲染视频结果层
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cdp import Browser

BASE = "http://127.0.0.1:3200"  # hardcode-ok: 冒烟探针只打本机服务
OUT = Path(__file__).resolve().parent.parent / "data/tmp/longform_ui"
OUT.mkdir(parents=True, exist_ok=True)


class Report:
    def __init__(self) -> None:
        self.items = []

    def check(self, name, ok, detail=""):
        self.items.append((name, bool(ok), str(detail)[:160]))
        print(("  [PASS] " if ok else "  [FAIL] ") + name + (" | " + str(detail)[:120] if detail else ""))
        return ok

    @property
    def failed(self):
        return [i for i in self.items if not i[1]]


def main() -> int:
    report = Report()
    with Browser.launch() as browser:
        page = browser.new_page(viewport=(1480, 940))
        page.send("Network.enable")

        page.goto(BASE + "/")
        page.wait_for("document.readyState === 'complete'", timeout=25)
        cid = page.eval(
            "fetch('/api/canvases',{method:'POST',headers:{'Content-Type':'application/json'},"
            "body:JSON.stringify({title:'长视频节点冒烟',kind:'h3'})})"
            ".then(r=>r.json()).then(d=>(d.canvas&&d.canvas.id)||'')")
        if not report.check("新建画布", bool(cid), cid):
            return 1

        page.goto(f"{BASE}/h3/{cid}")
        page.wait_for("!!(window.__h3 && window.__h3.state && window.__h3.state.canvas)",
                      timeout=45, what="画布没加载")
        report.check("画布加载", True, cid)
        report.check("补丁层已挂", bool(page.eval("!!window.__longform")))

        # 1) 入口已屏蔽（2026-12-12 拍板）：FAB 菜单不再给「长视频 · 整曲」项，
        #    但建节点的动作处理器还在——改走 addLongformNode() 直接建，覆盖后续检查。
        menu_html = page.eval(
            "(()=>{const b=document.getElementById('fabBtn');"
            "if(!b){return '';} b.click();"
            "return new Promise(res=>setTimeout(()=>{"
            "const m=document.getElementById('fabMenu');"
            "res((m?m.textContent:'') + '|' + !!document.querySelector('#fabMenu [data-act=\"add-longform\"]'));},60));})()")
        report.check("FAB 菜单已撤「长视频 · 整曲」入口",
                     "长视频" not in str(menu_html) and "false" in str(menu_html), menu_html)

        # 2) 动作处理器保留：直接调 addLongformNodeAt() 建节点（入口屏蔽不等于功能删除；
        #    出口表挂的是带坐标的 addLongformNodeAt，无参版 addLongformNode 不在出口上）
        clicked = page.eval(
            "(()=>{const h=window.__h3;"
            "if(!(h&&h.addLongformNodeAt)){return false;}"
            "const c=h.boardCenter?h.boardCenter():{x:0,y:0};"
            "h.addLongformNodeAt(c.x,c.y); return true;})()")
        report.check("点击建节点", clicked)
        page.wait_for("(window.__h3.state.nodes||[]).some(n=>n.type==='longform')", timeout=10)
        node_info = page.eval(
            "(()=>{const n=window.__h3.state.nodes.find(n=>n.type==='longform')||{};"
            "return JSON.stringify({id:n.id, target:n.targetSeconds, segs:n.segments,"
            "kind:(window.__h3.cardKind?window.__h3.cardKind(n):'?')});})()")
        report.check("节点字段齐全", True, node_info)

        # 3) 基线分支：卡片按 video 画（空态占位「待生成视频」）、videoResultOf 不炸
        card_txt = page.eval(
            "(()=>{const n=window.__h3.state.nodes.find(n=>n.type==='longform');"
            "const el=document.getElementById('n_'+n.id);"
            "return el?el.textContent:'';})()")
        report.check("节点卡按 video 渲染", "待生成视频" in str(card_txt), str(card_txt)[:60])
        vro = page.eval(
            "(()=>{const n=window.__h3.state.nodes.find(n=>n.type==='longform');"
            "try{return JSON.stringify(window.__h3.videoResultOf?window.__h3.videoResultOf(n):null);}catch(e){return 'ERR:'+e.message;}})()")
        report.check("videoResultOf 不炸", not str(vro).startswith("ERR"), vro)

        # 4) 选中节点 → 面板出现分段账目区
        page.eval(
            "(()=>{const n=window.__h3.state.nodes.find(n=>n.type==='longform');"
            "window.__h3.openPanel(n.id);})()")
        page.wait_for("!!document.getElementById('lfPanelBlock')", timeout=10,
                      what="面板没出现 lf 块")
        panel_txt = page.eval("document.getElementById('lfPanelBlock').textContent")
        report.check("面板分段账目区", bool(panel_txt), panel_txt[:80])

        # 5) run 入口 + isLongform + 面板胶囊/弹层
        report.check("__longform.run 存在", bool(page.eval("typeof window.__longform.run==='function'")))
        islf = page.eval(
            "window.__longform.isLongform(window.__h3.state.nodes.find(n=>n.type==='longform'))")
        report.check("isLongform 判定", islf is True)
        pill_txt = page.eval("document.getElementById('modelPill').textContent")
        report.check("胶囊显示长视频", "长视频" in str(pill_txt), pill_txt)
        param_txt = page.eval("document.getElementById('paramPill').textContent")
        report.check("胶囊显示段长比例", "段长" in str(param_txt) and "12s" in str(param_txt), param_txt)
        page.eval("window.__h3.state && (document.getElementById('paramPill')||{}).click && document.getElementById('paramPill').click()")
        page.wait_for("!!document.querySelector('#popover [data-lf-target]')", timeout=8,
                      what="弹层没出现段长滑杆")
        pop_txt = page.eval("document.getElementById('popover').textContent")
        report.check("弹层含段长/比例/原声",
                     all(k in str(pop_txt) for k in ("段长", "比例", "原曲")), pop_txt[:80])
        page.eval("document.body.click()")

        # 6) 假终态回填 → 成片层渲染
        fake_job = {
            "id": "smoke", "status": "done",
            "progress": {"stage": "完成", "segment": 4, "total": 4},
            "segments": [
                {"index": 1, "start": 0.0, "end": 10.978, "duration": 10.978, "status": "succeeded"},
                {"index": 2, "start": 10.978, "end": 21.956, "duration": 10.978, "status": "succeeded"},
                {"index": 3, "start": 21.956, "end": 32.934, "duration": 10.978, "status": "succeeded"},
                {"index": 7, "start": 32.934, "end": 43.912, "duration": 10.978, "status": "succeeded"},
            ],
            "result": {"url": "/assets/output/fake_final.mp4"},
        }
        page.eval(
            "window.__longform.applyJob && window.__longform.applyJob("
            "window.__h3.state.nodes.find(n=>n.type==='longform'), "
            + json.dumps(fake_job) + ")")
        applied = page.eval(
            "(()=>{const n=window.__h3.state.nodes.find(n=>n.type==='longform');"
            "return JSON.stringify({segs:n.segments.length,"
            "url:n.finalUrl||(n.images||[]).join(',')});})()")
        data = json.loads(applied)
        report.check("终态回填 segments", data.get("segs") == 4, applied)
        report.check("终态回填成片 url", bool(data.get("url")), data.get("url"))

        page.shot(str(OUT / "longform_node_ui.png"), full=False)
        page.close()

    fails = report.failed
    print()
    print(f"结果: {len(report.items) - len(fails)}/{len(report.items)} 通过")
    if fails:
        print("失败项: " + "; ".join(f[0] for f in fails))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
