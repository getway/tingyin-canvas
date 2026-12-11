"""探针：画布预览层会不会按 kind 换媒体元素（单帧 <img> / 动图 <video>）。

为什么要有这一条：后端把帧号、地址、kind 都给对了，前端这层只要认错一次元素，
现象就是「任务在跑、百分比在跳、卡片一片黑」——那种错在纯逻辑单测里看不出来
（要真 DOM 才暴露），所以放到浏览器里跑。

用法（先起服务，再加一个正在跑的任务或任意 prompt_id）：
  python tests/probe_canvas_preview_media.py <canvas_id> [prompt_id]

不带 prompt_id 时只验元素切换；带了就顺带验「真能播起来」（currentTime 会走）。
"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import cdp  # noqa: E402

BASE = "http://127.0.0.1:3200"

INJECT = """
(() => {
  const host = document.createElement('div');
  host.id = 'n_PROBE1';
  host.style.cssText = 'position:absolute;left:24px;top:24px;width:320px;height:200px;';
  document.body.appendChild(host);
  return !!window.__cgp;
})()
"""

PAINT = """
(() => {
  const kind = %s, url = %s;
  window.__cgp.paint('PROBE1', {status: 'running',
    progress: {pct: 50, preview: {url: url, kind: kind}, phase_label: '采样中', eta_s: 90}});
  const layer = document.querySelector('#n_PROBE1 .cgp-layer');
  if (!layer) return {err: 'no layer'};
  const v = layer.querySelector('video');
  const img = layer.querySelector('img');
  return {video: !!v, image: !!img,
          src: (v || img || {getAttribute: () => ''}).getAttribute('src'),
          muted: v ? v.muted : null, loop: v ? v.loop : null,
          bar: !!layer.querySelector('.cgp-bar'),
          label: (layer.querySelector('.cgp-bar span') || {}).textContent || ''};
})()
"""

PLAY = """
(async () => {
  const v = document.querySelector('#n_PROBE1 video');
  if (!v) return {err: 'no video'};
  const t0 = v.currentTime;
  await new Promise(r => setTimeout(r, 1200));
  return {duration: v.duration, readyState: v.readyState, t0: t0,
          t1: v.currentTime, advanced: v.currentTime > t0 + 0.05, paused: v.paused};
})()
"""


def main(argv: list) -> int:
    canvas_id = (argv[1] if len(argv) > 1 else "").strip()
    prompt_id = (argv[2] if len(argv) > 2 else "").strip()
    if not canvas_id:
        print("用法：python tests/probe_canvas_preview_media.py <canvas_id> [prompt_id]")
        return 2
    video_url = ("%s/api/gen/preview/%s?v=1" % (BASE, prompt_id) if prompt_id
                 else "/api/gen/preview/probe-000000?v=1")
    ok = True
    with cdp.Browser.launch(headless=True, viewport=(1200, 800)) as browser:
        page = browser.new_page()
        page.goto("%s/h3/%s" % (BASE, canvas_id))
        page.wait_for("!!window.__cgp", timeout=30)
        page.eval(INJECT)

        as_video = page.eval(PAINT % (json.dumps("video"), json.dumps(video_url)))
        print("动图帧 →", as_video)
        if not as_video.get("video") or as_video.get("image"):
            print("FAIL：动图帧没有换成 <video>")
            ok = False
        if prompt_id:
            played = page.eval(PLAY)
            print("播放 →", played)
            if not played.get("advanced"):
                print("FAIL：<video> 没播起来")
                ok = False

        as_image = page.eval(PAINT % (json.dumps("image"), json.dumps(video_url)))
        print("单帧 →", as_image)
        if not as_image.get("image") or as_image.get("video"):
            print("FAIL：单帧没有换回 <img>")
            ok = False
        page.close()
    print("PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
