# -*- coding: utf-8 -*-
"""主页任务关联与 AI 应用预填回归（隔离临时数据目录，真实 Chromium/CDP）。

两条用户口径：
1. 主页触发/展示的任务也要有任务关联显示：顶栏「任务」胶囊 → 任务队列 → 右侧详情抽屉，
   抽屉里看得到触发页面（首页综合台）、关联应用与「在 AI 应用打开」；
2. 跳到 AI 应用时不能是空表单：首页这次任务的提示词与参数（以及任务账本里的提示词/参数）
   默认预填到模型应用页，刷新 / 从任务抽屉进入也能还原。
"""
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from scripts.cdp_full_flow import cdp, free_port, start_server  # noqa: E402

MODEL_ID = "builtin/qwen21-turbo-t2i"
PROMPT = "首页任务预填校验：雨夜霓虹街角，电影感静帧"
ASPECT = "16:9 (Widescreen)"
MP = 2
SEED = 4242


def _get_json(url):
    with urllib.request.urlopen(url, timeout=20) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _seed_task(home, port):
    """往隔离任务账本落一条首页触发任务（真实接口读同一份 data/tasks）。"""
    tid = "task_home_prefill_fixture"
    now = time.time()
    task = {
        "id": tid, "task_id": tid, "type": "comfy", "provider": "",
        "model_id": MODEL_ID, "status": "succeeded",
        "created_at": now, "started_at": now + 0.2, "finished_at": now + 1.2,
        "snapshot_id": "", "workflow_name": MODEL_ID,
        "endpoint": "http://127.0.0.1:8188",
        "request": {
            "model_id": MODEL_ID, "prompt": PROMPT,
            "params": {"aspect_ratio": ASPECT, "megapixels": MP, "seed": SEED},
            "snapshot": {"label": "首页综合台"},
        },
        "result": {"images": ["/static/images/logo.png"], "videos": [], "audios": [],
                   "texts": [], "files": [], "items": []},
        "error": "",
        "events": [
            {"at": now, "status": "queued", "note": "已提交，任务进入队列"},
            {"at": now + 1.2, "status": "succeeded", "note": "生成完成"},
        ],
    }
    tasks_dir = Path(home) / "data" / "tasks"
    tasks_dir.mkdir(parents=True, exist_ok=True)
    (tasks_dir / (tid + ".json")).write_text(
        json.dumps(task, ensure_ascii=False), encoding="utf-8")
    return tid


def _check_home_drawer(page, base, tid):
    page.goto(base + "/")
    page.wait_for("!!document.querySelector('#homeTaskMount #h3ActPill')", timeout=20)
    assert page.eval("document.querySelector('#homeTaskMount #h3ActPill').textContent").strip().startswith("任务")
    page.eval("document.querySelector('#homeTaskMount #h3ActPill').click()")
    page.wait_for("!document.querySelector('#h3ActPanel').hidden", timeout=15)
    page.wait_for("!!document.querySelector('#h3ActPanel .h3-act-row[data-id=\"%s\"]')" % tid, timeout=15)
    row_text = page.eval("document.querySelector('#h3ActPanel .h3-act-row[data-id=\"%s\"]').textContent" % tid)
    assert "首页综合台" in row_text, row_text
    page.eval("document.querySelector('#h3ActPanel .h3-act-row[data-id=\"%s\"]').click()" % tid)
    page.wait_for("!!document.querySelector('#h3ActDrawer:not([hidden])')", timeout=15)
    page.wait_for("document.querySelector('#h3ActDrawer .h3-act-dbody').textContent.indexOf('首页综合台') >= 0", timeout=15)
    body = page.eval("document.querySelector('#h3ActDrawer').textContent")
    assert "触发页面" in body and "关联" in body and "提示词" in body and "参数" in body, body[:800]
    href = page.eval("(document.querySelector('#h3ActDrawer a.h3-act-btn') || {}).getAttribute('href') || ''")
    assert "/model-app?" in href and MODEL_ID.replace("/", "%2F") in href and tid in href, href
    assert "在 AI 应用打开" in page.eval("document.querySelector('#h3ActDrawer .h3-act-dfoot').textContent")
    page.eval("document.querySelector('#h3ActDrawer .h3-act-x').click()")


def _check_task_prefill(page, base, tid):
    page.goto(base + "/model-app?id=" + MODEL_ID.replace("/", "%2F") + "&task=" + tid + "&from=home")
    page.wait_for("!!document.querySelector('#promptInput')", timeout=20)
    page.wait_for("document.querySelector('#promptInput').value.length > 0", timeout=15)
    assert page.eval("document.querySelector('#promptInput').value") == PROMPT
    assert page.eval("(document.querySelector('select[data-param=\"aspect_ratio\"]') || {}).value") == ASPECT
    assert page.eval("String((document.querySelector('input[data-param=\"megapixels\"]') || {}).value)") == str(MP)
    assert page.eval("String((document.querySelector('input[data-param=\"seed\"]') || {}).value)") == str(SEED)
    note = page.eval("document.querySelector('#prefillNote').hidden ? '' : document.querySelector('#prefillNote').textContent")
    assert "已预填" in note and tid in note, note
    print("home task drawer + task prefill OK")


def _check_live_handoff(page, base):
    """主页提交（拦截生成接口）→ 在 AI 应用打开：提示词与参数跟着带过去。"""
    page.goto(base + "/")
    page.wait_for("!!document.querySelector('#homeHubWrap')", timeout=20)
    page.wait_for("document.querySelector('#hubModelLabel').textContent !== '暂未接入模型'", timeout=15)
    page.eval("document.querySelector('[data-hub-tab=\"image\"]').click()")
    page.eval("document.querySelector('#hubModelBtn').click()")
    page.wait_for("!document.querySelector('#mpOverlay').hidden", timeout=15)
    page.wait_for("!!document.querySelector('#mpOverlay .mp-card[data-id=\"%s\"]')" % MODEL_ID, timeout=15)
    page.eval("document.querySelector('#mpOverlay .mp-card[data-id=\"%s\"]').click()" % MODEL_ID)
    page.wait_for("document.querySelector('#mpOverlay').hidden", timeout=15)
    page.eval("document.querySelector('#hubPrompt').value = %s; document.querySelector('#hubPrompt').dispatchEvent(new Event('input', {bubbles:true}))" % json.dumps(PROMPT))
    # 高级参数：显式填种子，证明参数不只停在默认值
    page.wait_for("!!document.querySelector('#hubAdvBtn')", timeout=10)
    page.eval("document.querySelector('#hubAdvBtn').click()")
    page.wait_for("!!document.querySelector('#hubAdvPop [data-adv=\"seed\"]')", timeout=10)
    page.eval("""(() => {
      const el = document.querySelector('#hubAdvPop [data-adv="seed"]');
      el.value = '%s';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      el.dispatchEvent(new Event('change', {bubbles: true}));
    })()""" % SEED)
    page.eval("document.querySelector('#hubAdvBtn').click()")
    # 拦截本次生成：只认这两个路由，其它照常走服务端
    page.eval("""(() => {
      const orig = window.fetch.bind(window);
      window.fetch = function (url, opt) {
        const u = String(url || '');
        if (u === '/api/gen/tasks' && opt && String(opt.method || '').toUpperCase() === 'POST') {
          window.__fakePayload = JSON.parse(opt.body || '{}');
          return Promise.resolve(new Response(JSON.stringify({task_id: 'task_fake_live'}), {status: 200, headers: {'Content-Type': 'application/json'}}));
        }
        if (u === '/api/gen/tasks/task_fake_live') {
          return Promise.resolve(new Response(JSON.stringify({task_id: 'task_fake_live', status: 'succeeded', result: {images: ['/static/images/logo.png']}}), {status: 200, headers: {'Content-Type': 'application/json'}}));
        }
        return orig(url, opt);
      };
    })()""")
    page.eval("document.querySelector('#hubSendBtn').click()")
    page.wait_for("!!document.querySelector('#hubLive [data-live-act=\"open-app\"]')", timeout=30)
    page.wait_for("!!document.querySelector('#hubLive [data-live-act=\"task-detail\"]')", timeout=30)
    assert page.eval("!!document.querySelector('#hubLive.is-ok')"), "等待生成完成态失败"
    payload = page.eval("JSON.stringify(window.__fakePayload || {})")
    sent = json.loads(payload)
    assert sent.get("prompt") == PROMPT, sent
    assert int((sent.get("params") or {}).get("seed", 0)) == SEED, sent
    page.eval("document.querySelector('#hubLive [data-live-act=\"open-app\"]').click()")
    page.wait_for("location.pathname === '/model-app'", timeout=20)
    page.wait_for("document.querySelector('#promptInput') && document.querySelector('#promptInput').value.length > 0", timeout=20)
    assert page.eval("document.querySelector('#promptInput').value") == PROMPT
    assert page.eval("String((document.querySelector('input[data-param=\"seed\"]') || {}).value)") == str(SEED)
    sent_mp = (sent.get("params") or {}).get("megapixels")
    if sent_mp is not None:
        assert page.eval("String((document.querySelector('input[data-param=\"megapixels\"]') || {}).value)") == str(sent_mp)
    sent_aspect = (sent.get("params") or {}).get("aspect_ratio")
    if sent_aspect:
        assert page.eval("(document.querySelector('select[data-param=\"aspect_ratio\"]') || {}).value") == str(sent_aspect)
    assert "已预填" in page.eval("document.querySelector('#prefillNote').textContent")
    assert "task_fake_live" in page.eval("location.search")
    print("home live task handoff prefill OK")


def _check_handoff_without_task(page, base):
    """任务账本查不到（如刚提交、还没落详情）时，sessionStorage 交接仍能把表单填满。"""
    page.goto(base + "/")
    page.wait_for("!!document.querySelector('#homeTaskMount #h3ActPill')", timeout=20)
    page.eval("""(() => {
      sessionStorage.setItem('tingyin.modelAppHandoff.v1', JSON.stringify({
        modelId: '%s', prompt: %s,
        params: {aspect_ratio: %s, megapixels: %s, seed: %s},
        refs: {}, taskId: ''
      }));
    })()""" % (MODEL_ID, json.dumps(PROMPT), json.dumps(ASPECT), MP, SEED))
    page.goto(base + "/model-app?id=" + MODEL_ID.replace("/", "%2F") + "&from=home")
    page.wait_for("document.querySelector('#promptInput') && document.querySelector('#promptInput').value.length > 0", timeout=20)
    assert page.eval("document.querySelector('#promptInput').value") == PROMPT
    assert page.eval("String((document.querySelector('input[data-param=\"seed\"]') || {}).value)") == str(SEED)
    assert "已预填" in page.eval("document.querySelector('#prefillNote').textContent")
    print("home handoff without task fallback OK")


class HomeTaskHandoffTests(unittest.TestCase):
    def test_home_task_drawer_and_model_app_prefill(self):
        if os.environ.get("TINGYIN_SKIP_BROWSER"):
            self.skipTest("要求跳过浏览器测试")
        proc = subprocess.run([sys.executable, str(Path(__file__).resolve()), "--run"],
                              capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=240)
        self.assertEqual(proc.returncode, 0, (proc.stdout + proc.stderr)[-5000:])


if __name__ == "__main__":
    if "--run" in sys.argv:
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as home, patch.dict(os.environ, SIMPLE_HOME=home, SIMPLE_PORT="0"):
            port = free_port()
            prev = set(threading.enumerate())
            server = start_server(port)
            try:
                base = f"http://{cdp.LOOPBACK}:{port}"
                models = _get_json(base + "/api/gen/models").get("models") or []
                assert any(m.get("id") == MODEL_ID for m in models), "测试模型不在目录里"
                tid = _seed_task(home, port)
                with cdp.Browser.launch(headless=True) as browser:
                    page = browser.new_page()
                    _check_home_drawer(page, base, tid)
                    _check_task_prefill(page, base, tid)
                    _check_live_handoff(page, base)
                    _check_handoff_without_task(page, base)
                    assert not browser.exceptions, browser.exceptions
            finally:
                server.should_exit = True
                for t in set(threading.enumerate()) - prev:
                    if t.name.endswith("(run)"):
                        t.join(timeout=5)
    else:
        unittest.main(verbosity=2)
