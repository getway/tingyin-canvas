"""首页多功能创作综合台的隔离浏览器回归（使用项目既有 CDP 驱动和临时数据目录）。"""
import os
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from scripts.cdp_full_flow import cdp, free_port, start_server  # noqa: E402


def check_hub(page, base):
    page.goto(base + "/")
    page.wait_for("!!document.querySelector('#homeHubWrap')")
    # 1. 默认显示多功能综合台，替代旧横幅
    assert not page.eval("document.querySelector('#homeHubWrap').hidden")
    assert page.eval("document.querySelector('#homeBannerWrap').hidden")
    assert page.eval("document.querySelector('.hub-heading').textContent.trim()") == "今天想创作点什么？"

    # 2. 四类生成标签切换 + 快捷预设填入（长视频已并入「视频」内的开关选项；音乐生成本版本停用）
    for tab, expect_sub in (
        ("agent", "先和 Agent 聊清意图"),
        ("image", "直接调用已接入图片模型"),
        ("video", "直接生成视频片段"),
        ("audio", "直接调用已接入音频模型"),
    ):
        page.eval(f"document.querySelector('[data-hub-tab=\"{tab}\"]').click()")
        sub = page.eval("document.querySelector('#hubSub').textContent")
        assert expect_sub in sub, (tab, sub)
        assert page.eval("document.querySelectorAll('#hubChips .hub-chip').length >= 4"), tab
    assert page.eval("!document.querySelector('[data-hub-tab=\"music\"]')"), "音乐生成本版本停用，不应有 AI 音乐标签"
    page.eval("document.querySelector('[data-hub-tab=\"video\"]').click()")
    assert page.eval("!!document.querySelector('#hubVideoModeBtn')"), "视频页应包含长视频模式开关"

    # 3. 回到 AI Agent：点击预设填入输入框 + 确认方案开关
    page.eval("document.querySelector('[data-hub-tab=\"agent\"]').click()")
    page.eval("document.querySelector('#hubChips .hub-chip').click()")
    assert len(page.eval("document.querySelector('#hubPrompt').value.trim()")) > 10
    before = page.eval("document.querySelector('#hubConfirmToggle').textContent")
    page.eval("document.querySelector('#hubConfirmToggle').click()")
    after = page.eval("document.querySelector('#hubConfirmToggle').textContent")
    assert before != after and "自动执行" in after

    # 4. 图片标签打开选模型面板（与画布节点共用 ModelPicker）：搜索、厂商胶囊、选中回填
    page.eval("document.querySelector('[data-hub-tab=\"image\"]').click()")
    page.wait_for("document.querySelector('#hubExtraCtrl').textContent.includes('·')")
    page.eval("document.querySelector('#hubModelBtn').click()")
    page.wait_for("!document.querySelector('#mpOverlay').hidden")
    # 目录异步加载：等卡片出来再断言（胶囊 = 全部厂商 + 至少一个厂商名）
    page.wait_for("document.querySelectorAll('#mpOverlay .mp-card:not(.mp-card-auto)').length >= 2")
    assert page.eval("document.querySelectorAll('#mpOverlay [data-mp-vendor]').length >= 2"), "厂商筛选胶囊缺失"
    assert page.eval("!!document.querySelector('#mpOverlay .mp-card-auto')"), "「自动（推荐）」卡缺失"
    page.eval("document.querySelectorAll('#mpOverlay .mp-card:not(.mp-card-auto)')[0].click()")
    page.wait_for("document.querySelector('#mpOverlay').hidden")
    assert page.eval("document.querySelector('#hubModelLabel').textContent") != "自动（推荐）"
    # 重开面板：再点「自动（推荐）」清掉锁定，标签回到自动
    page.eval("document.querySelector('#hubModelBtn').click()")
    page.wait_for("!document.querySelector('#mpOverlay').hidden")
    page.eval("document.querySelector('#mpOverlay .mp-card-auto').click()")
    page.wait_for("document.querySelector('#mpOverlay').hidden")
    assert page.eval("document.querySelector('#hubModelLabel').textContent") == "自动（推荐）"

    # 4b. 选择器不串类（2026-12-23 主页全测试 P0-2/P1-1 回归）：
    #     先开图片再开视频，60 秒缓存内视频不能变 0 个；音频只列音频、标题不叠字。
    page.eval("document.querySelector('[data-hub-tab=\"video\"]').click()")
    page.eval("document.querySelector('#hubModelBtn').click()")
    page.wait_for("!document.querySelector('#mpOverlay').hidden")
    page.wait_for("document.querySelectorAll('#mpOverlay .mp-card:not(.mp-card-auto)').length >= 2")
    assert page.eval("document.querySelector('#mpTitle').textContent") == "选择视频模型"
    page.eval("document.querySelector('#mpClose').click()")
    page.eval("document.querySelector('[data-hub-tab=\"audio\"]').click()")
    page.eval("document.querySelector('#hubModelBtn').click()")
    page.wait_for("!document.querySelector('#mpOverlay').hidden")
    page.wait_for("document.querySelectorAll('#mpOverlay .mp-card:not(.mp-card-auto)').length >= 1")
    assert page.eval("document.querySelector('#mpTitle').textContent") == "选择音频模型"
    audio_ids = page.eval(
        "Array.from(document.querySelectorAll('#mpOverlay .mp-card:not(.mp-card-auto)'))"
        ".map(e => e.dataset.id).join(',')")
    assert "h3-" not in audio_ids and "qwen21" not in audio_ids, audio_ids
    page.eval("document.querySelector('#mpClose').click()")

    # 5. 切到「画布」模式并直接新建画布跳转 /h3/<id>
    page.eval("document.querySelector('[data-hub-mode=\"canvas\"]').click()")
    assert page.eval("document.querySelector('#hubGenStage').hidden")
    assert not page.eval("document.querySelector('#hubCanvasStage').hidden")
    page.eval("document.querySelector('#hubCanvasTitle').value = '综合台测试画布'")
    page.eval("document.querySelector('#hubCanvasGo').click()")
    page.wait_for("location.pathname.startsWith('/h3/')", timeout=10)

    # 6. 返回首页：切换经典横幅后再点「恢复综合台」回到默认态
    page.goto(base + "/")
    page.wait_for("!!document.querySelector('#homeHubWrap')")
    page.eval("document.querySelector('.hub-tab-extra').click()")
    page.wait_for("!!document.querySelector('[data-apply]')")
    page.eval("document.querySelector('[data-apply]').click()")
    page.wait_for("document.querySelector('#homeHubWrap').hidden")
    assert not page.eval("document.querySelector('#homeBannerWrap').hidden")
    page.eval("document.querySelector('.bn-edit').click()")
    page.wait_for("!!document.querySelector('[data-use-hub]')")
    page.eval("document.querySelector('[data-use-hub]').click()")
    page.wait_for("!document.querySelector('#homeHubWrap').hidden")
    assert page.eval("document.querySelector('#homeBannerWrap').hidden")


def test_home_hub():
    subprocess.run([sys.executable, "-B", str(Path(__file__).resolve())], check=True, timeout=120)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, SIMPLE_HOME=home, SIMPLE_PORT="0"):
        port = free_port()
        previous = set(threading.enumerate())
        server = start_server(port)
        try:
            with cdp.Browser.launch(headless=True) as browser:
                check_hub(browser.new_page(), f"http://{cdp.LOOPBACK}:{port}")
                assert not browser.exceptions, browser.exceptions
        finally:
            server.should_exit = True
            for thread in set(threading.enumerate()) - previous:
                if thread.name.endswith("(run)"):
                    thread.join(timeout=5)
    print("首页多功能综合台：默认替换横幅、五类切换、模型目录、新建画布、横幅互切全部通过")
