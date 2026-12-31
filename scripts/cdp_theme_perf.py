"""只读主题/大画布验收：九主题对比度、节点几何、缩放帧时；截图落仓库外。"""
from __future__ import annotations

import argparse
import json
import statistics
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT / "scripts"), str(ROOT)]
import cdp  # noqa: E402

BOOT = r"""(() => {
localStorage.setItem('tingyin-ui-modern-v1',JSON.stringify({theme:'minimal-light',boxFx:'aurora',boxFxMigratedV0325:1}));
const original=window.fetch;window.__readOnlyWrites=0;
window.fetch=function(input,init){
 const url=typeof input==='string'?input:(input.url||'');
 const method=((init&&init.method)||(input&&input.method)||'GET').toUpperCase();
 if(!['GET','HEAD'].includes(method)&&/\/api\/canvases(?:\/|$)/.test(url)){
  window.__readOnlyWrites++;
  return Promise.resolve(new Response(JSON.stringify({detail:'readonly theme probe'}),{status:409,headers:{'Content-Type':'application/json'}}));
 }
 return original.call(this,input,init);
};
})()"""

SNAPSHOT = r"""(() => {
const root=document.documentElement, cs=getComputedStyle(root), H=window.__h3;
const canvas=document.createElement('canvas');canvas.width=canvas.height=1;
const ctx=canvas.getContext('2d');
function rgb(value){ctx.clearRect(0,0,1,1);ctx.fillStyle=value;ctx.fillRect(0,0,1,1);return [...ctx.getImageData(0,0,1,1).data];}
function mix(c,bg){const a=c[3]/255;return c.slice(0,3).map((v,i)=>v*a+bg[i]*(1-a));}
function lum(c){let a=c.map(v=>v/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);return a[0]*.2126+a[1]*.7152+a[2]*.0722;}
function ratio(a,b){a=lum(a);b=lum(b);return (Math.max(a,b)+.05)/(Math.min(a,b)+.05);}
function token(name,fallback){return cs.getPropertyValue(name).trim()||fallback;}
const board=rgb(token('--tc-board','#101114')).slice(0,3);
const card=mix(rgb(token('--tc-card-bg','#1f2026')),board);
const muted=mix(rgb(token('--tc-head-muted','#9a9ba3')),card);
const ink=mix(rgb(token('--ui-accent-ink','#7c6cff')),card);
const accent=rgb(token('--ui-accent','#7c6cff')).slice(0,3);
const on=rgb(token('--ui-on-accent','#ffffff')).slice(0,3);
const hidden=[...document.querySelectorAll('.ui-offscreen[data-ui-sized="1"]')];
const bad=hidden.filter(el=>{
 const rect=el.getBoundingClientRect(),s=H.state.view.s;
 const sizes=el.style.containIntrinsicSize.match(/[\d.]+/g)||[];
 return rect.width<=0||rect.height<=0||Math.abs(rect.width/s-Number(sizes[0]))>2||Math.abs(rect.height/s-Number(sizes[1]))>2;
});
const node=document.querySelector('#nodeLayer .h3-card'),wire=document.querySelector('#wireLayer .h3-wire');
return {theme:root.getAttribute('data-ui-theme'),nodes:H.state.nodes.length,connections:H.state.connections.length,
 domNodes:document.querySelectorAll('#nodeLayer .h3-node').length,view:{...H.state.view},
 contrasts:{muted:ratio(muted,card),selection:ratio(ink,card),primary:ratio(on,accent)},
 tokens:{muted:token('--tc-head-muted'),ink:token('--ui-accent-ink'),card:token('--tc-card-bg')},
 hiddenNodes:hidden.length,badGeometry:bad.length,animations:document.getAnimations().length,
 card:node&&{shadow:getComputedStyle(node).boxShadow,blur:getComputedStyle(node).backdropFilter},
 wire:wire&&{stroke:getComputedStyle(wire).stroke,opacity:getComputedStyle(wire).opacity,filter:getComputedStyle(wire).filter},
 virtual:window.__perfVirtual&&__perfVirtual.stats(),perf:window.UIPerf&&UIPerf.stats(),
 blockedWrites:window.__readOnlyWrites};})()"""

MOTION = r"""(async()=>{
const frames=[];let last=performance.now();
for(let i=0;i<30;i++){
 document.querySelector(i%2?'#btnZoomIn':'#btnZoomOut').click();
 await new Promise(requestAnimationFrame);const now=performance.now();frames.push(now-last);last=now;
}
return frames;
})()"""

RESTORE = r"""(async()=>{
const H=window.__h3, initial={...H.state.view};
const poster=document.querySelector('.ui-offscreen img.h3-vposter');
const node=poster?poster.closest('.h3-node'):document.querySelector('.ui-offscreen');
if(!node)return {applicable:false};
const video=!!poster;H.focusNode(node.dataset.id);
await new Promise(resolve=>setTimeout(resolve,1200));
const current=document.getElementById(node.id), media=current&&current.querySelector('video');
const result={applicable:true,visible:!!current&&!current.classList.contains('ui-offscreen'),
 width:current&&current.offsetWidth,height:current&&current.offsetHeight,
 videoRestored:!video||!!media,autoplay:!!media&&!media.paused};
H.state.view=initial;H.applyView();return result;
})()"""


FOCUS_TARGETS = r"""(() => {
const cards = [...document.querySelectorAll('#nodeLayer .h3-vposter,#nodeLayer .h3-media > video')]
  .map(el=>el.closest('.h3-node')).filter(el=>el && el.offsetWidth && el.offsetHeight);
if(!cards.length) return [];
const boxes=cards.map(el=>el.getBoundingClientRect()), s=__h3.state.view.s;
const counts=boxes.map(r=>boxes.filter(q=>Math.abs(q.x-r.x)<1000*s && Math.abs(q.y-r.y)<600*s).length);
return [cards[Math.floor(cards.length/2)],cards[counts.indexOf(Math.max(...counts))]].map(el=>el.dataset.id);
})()"""

FOCUS_MOTION = r"""(async(mode,step,count=30)=>{
const frames=[], H=__h3, board=document.getElementById('board'), b=board.getBoundingClientRect();
let last, changed=0;
for(let i=0;i<=count;i++){
 await new Promise(requestAnimationFrame);
 const now=performance.now();
 if(i)frames.push(now-last);
 last=now;
 if(i===count)break;
 const v=H.state.view, x=v.x, s=v.s;
 if(mode==='pan'){v.x+=i<15?step:-step;H.applyView();}
 else board.dispatchEvent(new WheelEvent('wheel',{clientX:b.left+b.width/2,clientY:b.top+b.height/2,
       deltaY:mode==='zoom'?(i%2?65:-65):step,bubbles:true,cancelable:true}));
 if(H.state.view.x!==x||H.state.view.s!==s)changed++;
}
return {frames,changed};
})"""

FOCUS_STATE = r"""(async(id)=>{
const b=document.getElementById('board').getBoundingClientRect();
const visible=[...document.querySelectorAll('#nodeLayer .h3-node')].filter(el=>{
 const r=el.getBoundingClientRect();
 return r.width>0 && r.height>0 && r.right>b.left && r.left<b.right && r.top<b.bottom && r.bottom>b.top;
});
const videos=visible.map(el=>el.querySelector('.h3-media > video')).filter(Boolean);
const outside=[...document.querySelectorAll('#nodeLayer .h3-media > video')].filter(v=>{
 const n=v.closest('.h3-node'), r=n.getBoundingClientRect();
 return v.paused && !n.matches('.sel,.running,.playing') &&
   (r.right<b.left-200||r.left>b.right+200||r.top>b.bottom+200||r.bottom<b.top-200);
});
const decoded=await Promise.all(videos.map(async v=>{
 if(!v.poster || !v.offsetWidth || !v.offsetHeight)return false;
 const img=new Image();img.src=v.poster;
 try{await img.decode();return img.naturalWidth>0;}catch(e){return false;}
}));
function hit(path){
 const m=path.getScreenCTM();
 if(!m||getComputedStyle(path).display==='none')return false;
 const length=path.getTotalLength();
 for(const t of [.5,.1,.9,.02,.98,.25,.75,.05,.95]){
  const p=path.getPointAtLength(length*t).matrixTransform(m);
  if(p.x>b.left&&p.x<b.right&&p.y>b.top&&p.y<b.bottom&&document.elementsFromPoint(p.x,p.y).includes(path))return true;
 }
 return false;
}
const wires=document.querySelectorAll('#wireLayer .h3-wire:not([data-pv-out]) + .h3-wire-hit');
const stats=__perfVirtual.stats();
return {scale:__h3.state.view.s, visible:visible.length, videos:videos.length, outside:outside.length,
 focused:visible.some(el=>el.dataset.id===id && el.querySelector('.h3-media > video')),
 holes:visible.filter(el=>el.classList.contains('ui-offscreen')||el.querySelector('.h3-vposter')).length,
 badPosters:decoded.filter(ok=>!ok).length, playing:videos.filter(v=>!v.paused).length,
 wireHit:[...wires].some(hit), virtual:stats};
})"""


def focus_motion(page, mode: str, step: int, state: str, count: int = 30) -> dict:
    before = metrics(page)
    sample = page.eval(FOCUS_MOTION + f"('{mode}',{step},{count})", timeout=90)
    after = metrics(page)
    time.sleep(.8)
    frames = sample["frames"]
    return {"frames_ms": frames, "changed": sample["changed"], "after": page.eval(state),
            "fps": 1000 / statistics.mean(frames), "p95_ms": sorted(frames)[int(.95 * len(frames))],
            "style_ms": 1000 * (after["RecalcStyleDuration"] - before["RecalcStyleDuration"])}


def measure_focus(page, out: Path) -> list[dict]:
    initial = page.eval("({...__h3.state.view})")
    targets = page.eval(FOCUS_TARGETS)
    if not targets:
        return [{"passed": False, "reason": "需要有视频卡片和可点击连线的大画布"}]
    results = []
    try:
        for name, step, target in zip(("middle", "dense"), (18, 48), targets):
            arg = json.dumps(target)
            page.eval("__h3.focusNode(" + arg + ")")
            time.sleep(2)
            state = FOCUS_STATE + "(" + arg + ")"
            row = {"name": name, "before": page.eval(state)}
            page.shot(str(out / ("focus-" + name + ".png")))
            row["pan"] = focus_motion(page, "pan", step, state)
            row["zoom"] = focus_motion(page, "zoom", step, state)
            row["in"] = focus_motion(page, "in", -50, state, 15)
            page.shot(str(out / ("detail-" + name + ".png")))
            row["out"] = focus_motion(page, "out", 50, state, 15)
            scans = row["before"]["virtual"]["scans"]
            modes = ["pan", "zoom", "in", "out"]
            states = [row["before"]] + [row[key]["after"] for key in modes]
            row["passed"] = all(s["focused"] and not s["outside"] and not s["holes"] and
                                not s["playing"] and not s["badPosters"] and s["virtual"]["enabled"]
                                and not s["virtual"]["thin"] and s["virtual"]["scans"] == scans
                                for s in states)
            row["passed"] &= all(row[k]["changed"] == len(row[k]["frames_ms"]) for k in modes)
            row["passed"] &= all(s["wireHit"] for s in states)
            row["passed"] &= row["in"]["after"]["scale"] >= 2 and abs(states[0]["scale"]-states[-1]["scale"]) < .001
            print(name, "PASS" if row["passed"] else "FAIL", "平移/缩放 FPS",
                  round(row["pan"]["fps"], 1), round(row["zoom"]["fps"], 1), flush=True)
            results.append(row)
            if name == "middle":
                page.eval("Object.assign(__h3.state.view," + json.dumps(initial) + ");__h3.applyView()")
                time.sleep(1)
    finally:
        page.eval("Object.assign(__h3.state.view," + json.dumps(initial) + ");__h3.applyView()")
    return results


def metrics(page) -> dict:
    return {row["name"]: row["value"] for row in page.send("Performance.getMetrics")["metrics"]}


def measure(page, out: Path, theme: str, motion: bool, layout_probe: str = "") -> dict:
    page.eval("window.__uiModernThemes.set(" + json.dumps(theme) + ")")
    time.sleep(.6)
    snapshot = page.eval(SNAPSHOT)
    if layout_probe:
        options = {"ignore": ["#world", "#nodeLayer", "#wireLayer", "#wires", "#grid", "#h3WireCanvas"]}
        snapshot["layout"] = page.eval("(" + layout_probe + ")(" + json.dumps(options) + ")")
    page.shot(str(out / (theme + ".png")))
    if motion:
        before = metrics(page)
        frames = page.eval(MOTION, timeout=90)
        after = metrics(page)
        snapshot["motion"] = {"frames_ms": frames, "mean_ms": statistics.mean(frames),
                              "p95_ms": sorted(frames)[int(.95 * (len(frames) - 1))],
                              "fps": len(frames) * 1000 / sum(frames)}
        snapshot["cpu_ms"] = {key: (after[key] - before.get(key, 0)) * 1000 for key in
                              ("ScriptDuration", "LayoutDuration", "RecalcStyleDuration", "TaskDuration")}
    snapshot["passed"] = (snapshot["badGeometry"] == 0 and
                          all(value >= 4.5 for value in snapshot["contrasts"].values()))
    if layout_probe and snapshot["layout"].get("problems"):
        snapshot["passed"] = False
    return snapshot


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True)
    parser.add_argument("--out", default="")
    parser.add_argument("--themes", nargs="*", default=["minimal-light", "minimal-dark", "anime", "cyber",
                                                       "forest", "ocean", "sakura", "retro", "aurora"])
    parser.add_argument("--motion", action="store_true", help="每套主题另跑30帧缩放采样")
    parser.add_argument("--layout", action="store_true", help="复用UI视觉验收技能的布局探针")
    parser.add_argument("--viewport", nargs=2, type=int, default=[1920, 1080])
    parser.add_argument("--restore", action="store_true", help="将视口外节点定位到近景并检查恢复")
    parser.add_argument("--focus", action="store_true", help="大画布近景平移、滚轮缩放、封面与连线命中检查")
    args = parser.parse_args(argv)
    out = Path(args.out) if args.out else Path(tempfile.mkdtemp(prefix="tingyin-theme-perf-"))
    if out.resolve().is_relative_to(ROOT):
        parser.error("截图与报告必须放仓库外")
    out.mkdir(parents=True, exist_ok=True)
    probe_path = ROOT / ".codebuddy/skills/ui-visual-verify/scripts/probe_layout.js"
    layout_probe = probe_path.read_text(encoding="utf-8") if args.layout else ""
    with cdp.Browser.launch(headless=True) as browser:
        page = browser.new_page(viewport=tuple(args.viewport))
        page.send("Page.addScriptToEvaluateOnNewDocument", source=BOOT)
        page.send("Performance.enable")
        page.goto(args.url)
        page.wait_for("window.__h3&&window.__uiModernThemes&&window.__h3.state.nodes.length>0", timeout=90)
        time.sleep(5)
        allowed = page.eval("window.__uiModernThemes.list")
        if not args.themes or set(args.themes) - set(allowed):
            parser.error("主题为空或包含未支持的主题")
        rows = [measure(page, out, theme, args.motion, layout_probe) for theme in args.themes]
        report = {"viewport": args.viewport, "headless": True, "themes": rows,
                  "exceptions": browser.exceptions, "resource_errors": browser.console_errors,
                  "readonly": True, "performance_note": "同机同视口比较帧时，不等同用户GPU浏览器帧率"}
        report["focus"] = measure_focus(page, out) if args.focus else []
        restore = page.eval(RESTORE) if args.restore else {}
        report["restore"] = restore
        (out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        for row in rows:
            print(row["theme"], "PASS" if row["passed"] else "FAIL", row["contrasts"],
                  "geometry", row["badGeometry"], flush=True)
        print("资源错误", len(browser.console_errors), "JS异常", len(browser.exceptions), "报告", out)
        restored = not restore.get("applicable") or (restore.get("visible") and restore.get("width", 0) > 0
                    and restore.get("height", 0) > 0 and restore.get("videoRestored") and not restore.get("autoplay"))
        if not all(row["passed"] for row in rows + report["focus"]) or browser.exceptions or not restored:
            return 1
        return 2 if browser.console_errors else 0


if __name__ == "__main__":
    raise SystemExit(main())
