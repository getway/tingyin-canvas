"""首页横幅的隔离浏览器回归，使用项目已有的 CDP 驱动和临时数据目录。"""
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


def check_editor(page, base):
    page.goto(base + "/")
    page.wait_for("document.querySelector('.home-hero .bn-art')?.naturalWidth > 0")
    assert not page.eval("document.querySelectorAll('#heroWall img').length")
    page.eval("document.querySelector('.bn-edit').click()")
    page.wait_for("!!document.querySelector('.bn-preview')")
    for style in ("dusk", "plain", "landscape", "wall", "wave"):
        page.eval(f"""document.querySelector('[data-choice="{style}"]').click()""")
        assert page.eval("document.querySelector('.bn-preview').dataset.style") == style
        assert page.eval("document.querySelector('.home-hero').dataset.style") == "wave"
    page.eval("""document.querySelector('[data-choice=dusk]').click();
        document.querySelector('[data-dim=tall]').click();
        document.querySelector('.bn-info input').click();
        document.querySelector('[data-apply]').click()""")
    page.goto(base + "/")
    page.wait_for("document.querySelector('.home-hero')?.dataset.style === 'dusk'")
    assert page.eval("document.querySelector('.home-hero').dataset.size") == "tall"
    assert page.eval("document.querySelector('#heroStats').hidden")
    page.goto(base + "/settings?tab=banner")
    page.wait_for("document.querySelector('.bn-preview')?.dataset.style === 'dusk'")
    page.eval("document.querySelector('[data-reset]').click();document.querySelector('[data-back]').click()")
    page.eval("document.querySelector('[data-sm-banner]').click()")
    page.wait_for("document.querySelector('.bn-preview')?.dataset.style === 'dusk'")
    page.eval("""(async () => {
        const file = await (await fetch('/static/images/home-wave.webp')).blob();
        const picker = document.querySelector('#smBannerHost input[type=file]');
        const data = new DataTransfer();
        data.items.add(new File([file], 'banner.webp', {type:'image/webp'}));
        picker.files = data.files;
        picker.dispatchEvent(new Event('change'));
    })()""")
    page.wait_for("document.querySelector('.bn-preview')?.dataset.style === 'custom'")
    assert page.eval("document.querySelector('.bn-preview img').src.startsWith('blob:')")
    page.eval("document.querySelector('[data-apply]').click()")
    page.wait_for("document.querySelector('#smRoot').hidden", timeout=10)
    page.goto(base + "/")
    page.wait_for("document.querySelector('.home-hero')?.dataset.style === 'custom'")
    page.wait_for("document.querySelector('.home-hero .bn-art')?.naturalWidth > 0")
    assert page.eval("new URL(document.querySelector('.home-hero .bn-art').src).pathname.startsWith('/assets/input/')")


def test_home_banner():
    # 隔离进程，避免其它测试已导入 app.config 时继承其数据目录。
    subprocess.run([sys.executable, "-B", str(Path(__file__).resolve())], check=True, timeout=120)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, SIMPLE_HOME=home, SIMPLE_PORT="0"):
        port = free_port()
        previous = set(threading.enumerate())
        server = start_server(port)
        try:
            with cdp.Browser.launch(headless=True) as browser:
                check_editor(browser.new_page(), f"http://{cdp.LOOPBACK}:{port}")
                assert not browser.exceptions, browser.exceptions
        finally:
            server.should_exit = True
            for thread in set(threading.enumerate()) - previous:
                if thread.name.endswith("(run)"):
                    thread.join(timeout=5)
    print("首页横幅预览、保存、取消、深链与本地图片通过")
