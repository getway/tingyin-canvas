"""简版导演台真浏览器回归：隔离 HOME、合成导演稿、假分镜助手，无 GPU/外部调用。"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys
import tempfile
import time
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "scripts"))


def click(page, selector):
    page.eval("document.querySelector(" + json.dumps(selector) + ").click()")


def field(page, selector, value):
    page.eval("(()=>{const t=document.querySelector(" + json.dumps(selector) + ");t.value="
              + json.dumps(value) + ";t.dispatchEvent(new Event('input',{bubbles:true}));"
              "t.dispatchEvent(new Event('change',{bubbles:true}));})()")


def check(page, expression, label):
    page.wait_for(expression, timeout=15, what=label)
    print("PASS " + label, flush=True)


def prompt_roundtrip(page):
    original = page.eval("document.querySelector('[data-lfs-seg-prompt]').value")
    for mode, editor, text in (("simple", "[data-lfs-seg-prompt]", "summary\n小桥上。"),
                               ("pro", "[data-lfd-prompt]", "一阵风吹过。"),
                               ("simple", "[data-lfs-seg-prompt]", "落叶随风起。"),
                               ("pro", "[data-lfd-prompt]", "微风吹散云。")):
        check(page, f"!!document.querySelector('{editor}')?.getClientRects().length", f"{mode} 提示词常显")
        check(page, """!document.querySelector('#lfdDirector [data-lfr]') &&
            document.querySelector('#lfdDirector [data-lfd-model-std]').value === 'rec:h3-multiref' &&
            !document.querySelector('#lfdDirector option[value="rec:h3-song-continuum"]')""", f"{mode} 多参模式且无录制入口")
        field(page, editor, text)
        other = 'pro' if mode == 'simple' else 'simple'
        click(page, f'[data-lfs="mode"][data-mode="{other}"]')
        target = "[data-lfs-seg-prompt]" if other == "simple" else "[data-lfd-prompt]"
        check(page, f"document.querySelector('#lfdDirector {target}')?.value === {json.dumps(text)}",
              "切换视图保留当前提示词")
    field(page, '[data-lfs-seg-prompt]', original)


def exercise(page, base, cid, out):
    page.goto(f"{base}/h3/{cid}")
    page.wait_for("!!(window.__lfd && window.__lfdSimple && window.__h3.state.canvas)")
    page.eval("window.__lfdSimple.setMode('simple');window.__lfd.openDirector('lf_test',0)")
    check(page, "!!document.querySelector('.lfs-frame')", "简版同屏预览、编辑器与镜头条")
    check(page, "document.querySelectorAll('[data-lfs-seg-prompt]').length===1", "只挂当前镜头编辑器")
    prompt_roundtrip(page)
    field(page, '[data-lfs-field="shotLabel"]', '测试新镜名')
    field(page, '[data-lfd-dur]', '6.5')
    check(page, "window.__h3.nodeById('lf_test').segments[1].start===6.5", "时长修改顺移后续边界")
    click(page, '[data-lfs="sel-shot"][data-idx="1"]')
    check(page, "document.querySelector('[data-lfs-seg-prompt]').dataset.idx==='1'", "切镜同步编辑器")
    field(page, '[data-lfs-field="seam"]', 'hard-cut')
    check(page, "window.__h3.nodeById('lf_test').segments[1].anchor===false", "独立切镜写回导演稿")
    click(page, '.lfs-strip [data-lfd="move-left"]')
    check(page, "window.__h3.nodeById('lf_test').segments[0].segmentId==='seg_test_2'", "排序保持稳定身份")
    click(page, '[data-lfs="step"][data-step="4"]')
    check(page, "document.querySelectorAll('.lfd-simple-wrap [data-lfd-ai-continuity]').length===1", "生成与后期只有一份设置")
    click(page, '[data-lfs="step"][data-step="3"]')
    click(page, '[data-lfs="step"][data-step="2"]')
    check(page, "!!document.querySelector('.lfs-plan-card')", "一键分镜统一入口")
    click(page, '[data-lfs="plan-go"]')
    check(page, "!!document.querySelector('[data-lfd=" + json.dumps('restory-apply') + "]')", "HTTP 分镜请求返回待审稿")
    check(page, "window.__h3.nodeById('lf_test').segments[0].segmentId==='seg_test_2'", "预览保留原稿")
    click(page, '[data-lfd="restory-cancel"]')
    check(page, "window.__lfd.restory===null", "取消分镜预览")
    click(page, '[data-lfs="plan-go"]')
    page.wait_for("!!document.querySelector('[data-lfd=" + json.dumps('restory-apply') + "]')")
    click(page, '[data-lfd="restory-apply"]')
    check(page, "window.__h3.nodeById('lf_test').segments[0].prompt==='假助手镜头一'", "确认应用并返回镜头编辑")
    check(page, "window.__h3.nodeById('lf_test')._restoryBackup.segments[0].segmentId==='seg_test_2'", "原分镜可回退")
    check(page, "!!document.querySelector('.lfs-filmstrip')", "应用后直接回工作区")
    page.eval("(()=>{window.__probeEditor=document.querySelector('[data-lfs-seg-prompt]');"
              "window.__lfd.forceRender();return true})()")
    page.eval("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))")
    check(page, "window.__probeEditor===document.querySelector('[data-lfs-seg-prompt]')", "状态刷新不重建未变编辑器")
    bounds = page.eval("(()=>{const a=document.querySelector('.lfd-simple-wrap').getBoundingClientRect();"
                       "const b=document.querySelector('.lfs-strip').getBoundingClientRect();"
                       "return {left:a.left,right:a.right,bottom:b.bottom,width:innerWidth,height:innerHeight};})()")
    assert 0 <= bounds["left"] and bounds["right"] <= bounds["width"]
    assert bounds["bottom"] <= bounds["height"]
    print("PASS 1280×720 主工作区无越界", flush=True)
    page.shot(str(out / "director-simple.png"))
    click(page, '[data-lfd="restory-rollback"]')
    check(page, "window.__h3.nodeById('lf_test').segments[0].segmentId==='seg_test_2'", "回退恢复镜头身份与顺序")
    click(page, '[data-act="save"]')
    page.wait_for("!window.__h3.state.dirty")
    page.goto(f"{base}/h3/{cid}")
    check(page, "!!window.__h3 && !!window.__h3.nodeById('lf_test') && "
          "window.__h3.nodeById('lf_test').segments[1].shotLabel==='测试新镜名'", "保存刷新保留镜头改动")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="")
    ap.add_argument("--serve", action="store_true", help="只启动隔离夹具，供现有浏览器验收；在输出目录创建 stop 文件后结束")
    args = ap.parse_args()
    home = Path(tempfile.mkdtemp(prefix="director-browser-"))
    os.environ.update(SIMPLE_HOME=str(home), SIMPLE_EXT_DISABLE="1", SIMPLE_OPEN_BROWSER="0")
    from cdp import Browser
    from cdp_full_flow import free_port, start_server
    from app import canvas_store, longform, longform_restory

    out = Path(args.out) if args.out else home / "tmp" / "shots"
    out.mkdir(parents=True, exist_ok=True)
    recipe = next(r for r in longform.recipes() if r.get("audio_required") is False)
    canvas = canvas_store.new_canvas("简版回归")
    segments = [{"segmentId": f"seg_test_{i+1}", "index": i+1, "start": i*8,
                 "end": (i+1)*8, "duration": 8, "prompt": f"原镜头{i+1}",
                 "status": "pending", "anchor": i > 0} for i in range(2)]
    canvas_store.save_nodes(canvas["id"], {"nodes": [{"id": "lf_test", "type": "longform",
        "x": 0, "y": 0, "recipeId": recipe["id"], "name": "测试长视频",
        "totalSeconds": 16, "targetSeconds": 8, "prompt": "测试人物走到窗边微笑",
        "segments": segments}], "connections": []})
    requests = []

    async def fake_plan(payload):
        requests.append(payload)
        return {"segments": [{"shotLabel": f"新镜头{i+1}", "start": i*8, "end": (i+1)*8,
            "duration": 8, "prompt": p, "anchor": i > 0, "seam": "tail-frame" if i else "hard-cut"}
            for i, p in enumerate(["假助手镜头一", "假助手镜头二"])],
            "fidelity": {"ok": True, "dialogue_kept": 0, "dialogue_total": 0,
                         "keywords_kept": 0, "keywords_total": 0}}

    port = free_port()
    server = None
    with mock.patch.object(longform_restory, "restoryboard", fake_plan):
        try:
            server = start_server(port)
            if args.serve:
                info = {"url": f"http://127.0.0.1:{port}/h3/{canvas['id']}"}
                (out / "server-info.json").write_text(json.dumps(info), encoding="utf-8")
                print(json.dumps(info), flush=True)
                while not (out / "stop").exists():
                    time.sleep(0.2)
                return 0
            with Browser.launch(viewport=(1280, 720)) as browser:
                page = browser.new_page(viewport=(1280, 720))
                exercise(page, f"http://127.0.0.1:{port}", canvas["id"], out)
            assert len(requests) == 2 and requests[0]["prompt"] == "测试人物走到窗边微笑"
            print("PASS 两次真实 HTTP 分镜往返；没有调用外部模型", flush=True)
        finally:
            if server:
                server.should_exit = True
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
