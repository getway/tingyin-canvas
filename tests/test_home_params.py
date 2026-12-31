# -*- coding: utf-8 -*-
"""首页模型筛选 + 参数规范的浏览器回归（隔离临时数据目录，真实 Chromium/CDP）。

覆盖：
- 图片页未附素材时模型弹层默认筛到「文生图」，纯编辑/重绘/扩图不混在列表里；
- 附 1 张参考图后自动切到「单图编辑」档，并展示当前素材提示；
- 视频时长区间/档位来自模型声明（H3 下限 1s、不设上限，Seedance 2.5 4–30s），有上限才会被夹回；
- 视频分辨率档位含 480p（864×480），与画布节点一致。
"""
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from scripts.cdp_full_flow import cdp, free_port, start_server  # noqa: E402

PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lYQ2WQAAAABJRU5ErkJggg=="


def _open_picker(page):
    page.eval("document.querySelector('#hubModelBtn').click()")
    page.wait_for("!document.querySelector('#mpOverlay').hidden", timeout=10)
    page.wait_for("document.querySelectorAll('#mpOverlay .mp-card').length >= 1", timeout=10)


def check_home_params(page, base):
    page.goto(base + "/")
    page.wait_for("!!document.querySelector('#homeHubWrap')", timeout=15)
    page.wait_for("document.querySelector('#hubModelLabel').textContent !== '暂未接入模型'", timeout=15)

    # 1) 图片页：无素材默认筛「文生图」，编辑/重绘/扩图模型不出现
    page.eval("document.querySelector('[data-hub-tab=\"image\"]').click()")
    _open_picker(page)
    active = page.eval("(document.querySelector('#mpTasks .mp-tchip.on') || {}).textContent || ''")
    assert "文生图" in active, active
    ids = page.eval("Array.from(document.querySelectorAll('#mpBody .mp-card:not(.mp-card-auto)')).map(c => c.dataset.id).join(',')")
    assert "builtin/qwen21-turbo-t2i" in ids, ids
    assert "builtin/qwen21-turbo-edit" not in ids and "builtin/qwen21-turbo-inpaint" not in ids, ids
    hint = page.eval("document.querySelector('#mpTaskHint').textContent")
    assert "未附参考素材" in hint and "文生图" in hint, hint
    # 切到「单图编辑」档：纯文生模型消失，编辑模型出现
    page.eval("document.querySelector('#mpTasks [data-mp-task=\"image.edit\"]').click()")
    page.wait_for("Array.from(document.querySelectorAll('#mpBody .mp-card:not(.mp-card-auto)')).some(c => c.dataset.id === 'builtin/qwen21-turbo-edit')", timeout=10)
    ids2 = page.eval("Array.from(document.querySelectorAll('#mpBody .mp-card:not(.mp-card-auto)')).map(c => c.dataset.id).join(',')")
    assert "builtin/qwen21-turbo-t2i" not in ids2, ids2
    page.eval("document.querySelector('#mpOverlay .mp-close').click()")

    # 2) 上传一张参考图后再开图片模型弹层：自动筛到单图编辑
    page.eval("""(() => {
      const bin = Uint8Array.from(atob('%s'), c => c.charCodeAt(0));
      const file = new File([bin], 'ref.png', { type: 'image/png' });
      const dt = new DataTransfer(); dt.items.add(file);
      const inp = document.querySelector('#hubFileInput');
      inp.files = dt.files;
      inp.dispatchEvent(new Event('change', { bubbles: true }));
    })()""" % PNG_B64)
    page.wait_for("document.querySelectorAll('#hubAtts .hub-att').length >= 1", timeout=15)
    _open_picker(page)
    active2 = page.eval("(document.querySelector('#mpTasks .mp-tchip.on') || {}).textContent || ''")
    assert "单图编辑" in active2, active2
    hint2 = page.eval("document.querySelector('#mpTaskHint').textContent")
    assert "已附 1 张参考图" in hint2 and "单图编辑" in hint2, hint2
    ids3 = page.eval("Array.from(document.querySelectorAll('#mpBody .mp-card:not(.mp-card-auto)')).map(c => c.dataset.id).join(',')")
    assert "builtin/qwen21-turbo-edit" in ids3 and "builtin/qwen21-turbo-t2i" not in ids3, ids3
    page.eval("document.querySelector('#mpOverlay .mp-close').click()")

    # 3) 视频页：分辨率含 480p；默认 H3 时长 1s 以上不设上限（2026-12-12 取消 15s 限制）
    page.eval("document.querySelector('[data-hub-tab=\"video\"]').click()")
    page.wait_for("!!document.querySelector('#hubResBtn')", timeout=10)
    page.eval("document.querySelector('#hubResBtn').click()")
    respop = page.eval("document.querySelector('#hubResPop').innerText.replace(/\\n+/g, ' | ')")
    assert "480P" in respop and "864×480" in respop, respop
    page.eval("document.querySelector('#hubResBtn').click()")
    assert "8s" in page.eval("document.querySelector('#hubDurBtn').innerText"), "默认时长应取模型声明 default(8s)"
    page.eval("document.querySelector('#hubDurBtn').click()")
    dur = page.eval("JSON.stringify({max:(document.querySelector('[data-dur-range]')||{}).max, nmax:(document.querySelector('[data-dur-num]')||{}).max, hasMax:document.querySelector('[data-dur-num]').hasAttribute('max'), pills:Array.from(document.querySelectorAll('#hubDurPop [data-dur-val]')).map(b=>b.textContent), text:document.querySelector('#hubDurPop').innerText.replace(/\\n+/g,' | ')})")
    assert '"max":"30"' in dur and '"hasMax":false' in dur, dur
    assert "1s 以上" in dur and "1–15s" not in dur, dur
    # 填 30s 不再被夹回 15
    page.eval("""(() => {
      const n = document.querySelector('[data-dur-num]');
      n.value = '30'; n.dispatchEvent(new Event('change', { bubbles: true }));
    })()""")
    cur = page.eval("document.querySelector('[data-dur-num]').value + '|' + document.querySelector('[data-dur-range]').value")
    assert cur == "30|30", cur
    page.eval("document.querySelector('#hubDurBtn').click()")

    # 4) 选声明 30s 的模型：区间/滑块跟着变 4–30s，同一套控件不自定上限
    _open_picker(page)
    page.wait_for("!!document.querySelector('#mpBody .mp-card[data-id=\"doubao/seedance-25\"]')", timeout=10)
    page.eval("document.querySelector('#mpBody .mp-card[data-id=\"doubao/seedance-25\"]').click()")
    page.wait_for("document.querySelector('#mpOverlay').hidden", timeout=10)
    page.wait_for("document.querySelector('#hubModelLabel').textContent.includes('Seedance 2.5')", timeout=10)
    page.eval("document.querySelector('#hubDurBtn').click()")
    dur2 = page.eval("JSON.stringify({max:(document.querySelector('[data-dur-range]')||{}).max, nmax:(document.querySelector('[data-dur-num]')||{}).max, text:document.querySelector('#hubDurPop').innerText.replace(/\\n+/g,' | ')})")
    assert '"max":"30"' in dur2 and '"nmax":"30"' in dur2 and "4–30s" in dur2, dur2
    page.eval("document.querySelector('#hubDurBtn').click()")

    # 5) 音频弹层也有任务筛选行（任务档来自同一套任务模式）
    page.eval("document.querySelector('[data-hub-tab=\"audio\"]').click()")
    _open_picker(page)
    assert page.eval("!!document.querySelector('#mpTasks .mp-tchip')"), "音频模型弹层缺任务筛选"
    page.eval("document.querySelector('#mpOverlay .mp-close').click()")

    # 6) 模型应用页「换模型」也默认筛在同一任务类型（文生图模型不列出编辑/重绘）
    page.goto(base + "/model-app?id=builtin/qwen21-turbo-t2i")
    page.wait_for("!!document.querySelector('#modelChip') && !document.querySelector('#modelChip').hidden", timeout=15)
    page.wait_for("!document.querySelector('#modelChip').textContent.includes('读取')", timeout=10)
    page.eval("document.querySelector('#modelChip').click()")
    page.wait_for("!document.querySelector('#mpOverlay').hidden", timeout=10)
    page.wait_for("document.querySelectorAll('#mpOverlay .mp-card').length >= 1", timeout=10)
    active_app = page.eval("(document.querySelector('#mpTasks .mp-tchip.on') || {}).textContent || ''")
    assert "文生图" in active_app, active_app
    app_ids = page.eval("Array.from(document.querySelectorAll('#mpBody .mp-card:not(.mp-card-auto)')).map(c=>c.dataset.id).join(',')")
    assert "builtin/qwen21-turbo-t2i" in app_ids and "builtin/qwen21-turbo-edit" not in app_ids, app_ids
    page.eval("document.querySelector('#mpOverlay .mp-close').click()")
    print("home params/task UI OK")


class HomeParamsUiTests(unittest.TestCase):
    def test_home_params_and_task_filter(self):
        if os.environ.get("TINGYIN_SKIP_BROWSER"):
            self.skipTest("要求跳过浏览器测试")
        proc = subprocess.run([sys.executable, str(Path(__file__).resolve()), "--run"],
                              capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=180)
        self.assertEqual(proc.returncode, 0, (proc.stdout + proc.stderr)[-4000:])


if __name__ == "__main__":
    if "--run" in sys.argv:
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as home, patch.dict(os.environ, SIMPLE_HOME=home, SIMPLE_PORT="0"):
            port = free_port()
            prev = set(threading.enumerate())
            server = start_server(port)
            try:
                with cdp.Browser.launch(headless=True) as browser:
                    check_home_params(browser.new_page(), f"http://{cdp.LOOPBACK}:{port}")
                    assert not browser.exceptions, browser.exceptions
            finally:
                server.should_exit = True
                for t in set(threading.enumerate()) - prev:
                    if t.name.endswith("(run)"):
                        t.join(timeout=5)
    else:
        unittest.main(verbosity=2)
