# -*- coding: utf-8 -*-
"""顶栏胶囊组的数据源用例（标准库 unittest）。

钉的是 2026-12-11 顶栏「系统状态」那条链：`comfy.system_snapshot()` 读
ComfyUI `/system_stats` 一次，把显存 / 内存 / 版本归一化给胶囊；读不到时
返回 ok=False + reason，前端据此整块降级而不是报错。不真连 ComfyUI：
mock 掉 `_client`，喂真实脱敏后的字段形状。
"""
from __future__ import annotations

import os
import pathlib
import sys
import unittest
from contextlib import contextmanager
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
# 必须在 import app 之前把数据目录指到临时目录，避免污染本地数据
os.environ.setdefault("SIMPLE_HOME", "")
os.environ.setdefault("SIMPLE_OPEN_BROWSER", "0")

from app import comfy  # noqa: E402


def _payload():
    # ComfyUI 上报字节数；代码除以 1048576 得 MiB，所以 1 GiB = 1024 * 1048576 字节
    gib = 1024 * 1048576
    return {
        "system": {
            "os": "win32",
            "ram_total": 64 * gib,
            "ram_free": 26 * gib,
            "comfyui_version": "0.43.0",
            "python_version": "3.13.12 (main, Feb 12 2026) [MSC v.1944 64 bit]",
            "pytorch_version": "2.12.1+cu130",
        },
        "devices": [{"name": "cuda:0 Test GPU", "vram_total": 16 * gib,
                     "vram_free": 3 * gib}],
    }


class _Resp:
    status_code = 200

    def json(self):
        return _payload()


def _error_text(_resp):
    return "mock error"


class SystemSnapshotTests(unittest.TestCase):
    def _client(self, resp):
        @contextmanager
        def fake(*_a, **_kw):
            class C:
                def __enter__(self):
                    return self

                def __exit__(self, *_x):
                    return False

                def get(self, _path):
                    return resp
            yield C()
        return fake

    def test_normalizes_vram_ram_and_versions(self):
        with mock.patch.object(comfy, "_client", self._client(_Resp())):
            out = comfy.system_snapshot()
        self.assertTrue(out["ok"])
        self.assertEqual(out["device"], "cuda:0 Test GPU")
        self.assertEqual(out["vram"], {"total_mb": 16384, "free_mb": 3072, "used_mb": 13312})
        self.assertEqual(out["ram"], {"total_mb": 65536, "free_mb": 26624, "used_mb": 38912})
        self.assertEqual(out["versions"], {"comfyui": "0.43.0", "python": "3.13.12",
                                           "pytorch": "2.12.1+cu130"})
        self.assertEqual(out["os"], "win32")

    def test_missing_fields_do_not_break(self):
        class Empty(_Resp):
            def json(self):
                return {"system": {}, "devices": []}

        with mock.patch.object(comfy, "_client", self._client(Empty())):
            out = comfy.system_snapshot()
        self.assertTrue(out["ok"])
        self.assertEqual(out["vram"]["total_mb"], 0)
        self.assertEqual(out["ram"]["used_mb"], 0)
        self.assertEqual(out["versions"]["comfyui"], "")

    def test_unreachable_returns_reason(self):
        def boom(*_a, **_kw):
            raise OSError("offline")

        with mock.patch.object(comfy, "_client", side_effect=boom):
            out = comfy.system_snapshot()
        self.assertFalse(out["ok"])
        self.assertIn("offline", out["reason"])

    def test_non_200_returns_reason(self):
        class Bad(_Resp):
            status_code = 503

        with mock.patch.object(comfy, "_client", self._client(Bad())):
            with mock.patch.object(comfy, "_error_text", _error_text):
                out = comfy.system_snapshot()
        self.assertFalse(out["ok"])
        self.assertIn("mock error", out["reason"])


class TopbarHubWiringTests(unittest.TestCase):
    """锁住顶栏胶囊组的接线：脚本/CSS 已挂、数据源接口路径不漂、基线没被改。"""

    def test_hub_assets_wired_into_h3(self):
        html = (ROOT / "static" / "h3.html").read_text(encoding="utf-8")
        self.assertIn("/static/js/canvas-topbar-hub.js", html)
        self.assertIn("/static/css/canvas-topbar-hub.css", html)
        self.assertTrue((ROOT / "static" / "js" / "canvas-topbar-hub.js").exists())
        self.assertTrue((ROOT / "static" / "css" / "canvas-topbar-hub.css").exists())

    def test_hub_uses_status_and_system_endpoints(self):
        js = (ROOT / "static" / "js" / "canvas-topbar-hub.js").read_text(encoding="utf-8")
        self.assertIn("/api/status", js, "仓库/打赏地址必须来自 /api/status")
        self.assertIn("/api/system/stats", js, "系统读数必须来自 /api/system/stats")
        self.assertIn("/api/comfy/free", js, "一键清理必须走现有释放接口")
        self.assertNotIn("https://github.com/", js, "顶栏不得写死仓库地址")

    def test_system_stats_endpoint_registered(self):
        src = (ROOT / "app" / "routes_update.py").read_text(encoding="utf-8")
        self.assertIn('/api/system/stats', src)
        self.assertIn('comfy.system_snapshot', src)

    def test_help_and_contact_merged_into_one_pill(self):
        """打赏 + GitHub 合并成一颗「帮助联系」：单一浮层同时给说明/赞赏/GitHub。"""
        js = (ROOT / "static" / "js" / "canvas-topbar-hub.js").read_text(encoding="utf-8")
        self.assertIn('hubHelpBtn', js)
        self.assertIn('帮助联系', js)
        self.assertIn('GitHub 仓库', js, "合并浮层里要有 GitHub 入口")
        self.assertIn('data-help', js, "合并浮层里要有使用说明入口")
        self.assertIn('reward_qr', js, "合并浮层里要有赞赏码")
        # 旧的独立两颗胶囊已撤，别再回到四颗胶囊把顶栏顶出视口
        self.assertNotIn('hubRewardBtn', js)
        self.assertNotIn('hubGitBtn', js)

    def test_sys_readout_mounted_at_sidebar_bottom(self):
        """显存/内存读数挂左侧 #side，用 body-fixed 浮层避开侧栏 overflow:hidden。"""
        js = (ROOT / "static" / "js" / "canvas-topbar-hub.js").read_text(encoding="utf-8")
        css = (ROOT / "static" / "css" / "canvas-topbar-hub.css").read_text(encoding="utf-8")
        self.assertIn("$('side')", js)
        self.assertIn("side.appendChild(sysBar)", js)
        self.assertIn('hubSysBtn', js)
        self.assertIn('hubFreeBtn', js)
        self.assertIn("appendChild(pop)", js, "浮层必须挂 body，不能挂 overflow:hidden 的侧栏")
        self.assertIn('.h3-side-sys {', css)
        self.assertIn('position: fixed', css)

    def test_shortcut_entry_moved_into_more_menu(self):
        html = (ROOT / "static" / "h3.html").read_text(encoding="utf-8")
        js = (ROOT / "static" / "js" / "canvas-keys.js").read_text(encoding="utf-8")
        more = html.split('id="moreMenu"', 1)[1].split("</div>", 1)[0]
        self.assertIn('data-act="keys"', more)
        top_right = html.split('class="h3-top-right"', 1)[1].split("</header>", 1)[0]
        self.assertNotIn('id="btnKeys"', top_right)
        self.assertIn('#moreMenu [data-act="keys"]', js)

    def test_topbar_defaults_to_icons_keeping_dom_labels(self):
        """顶栏默认图标化：CSS 收文字省空间，但 DOM 文字保留给引导 byText / e2e 静态断言。"""
        css = (ROOT / "static" / "css" / "canvas-topbar-hub.css").read_text(encoding="utf-8")
        html = (ROOT / "static" / "h3.html").read_text(encoding="utf-8")
        # 图标化规则本身：收成方钮 + 隐藏 chip 内的 span
        self.assertIn(".h3-top .h3-chip { width: 30px; padding: 0; justify-content: center; }", css)
        self.assertIn(".h3-top .h3-chip > span { display: none; }", css)
        self.assertIn(".h3-hub-help-text { display: none; }", css)
        # DOM 文字必须留着：引导 byText 读 textContent、e2e 断言文案在 top_right
        for label in ("排版模板", "适配视图", "更多", "新手引导"):
            self.assertIn(label, html, "DOM 文字「%s」被删了，引导 byText 会失效" % label)
        # 图标化后靠 title 辨认：原本没 title 的两个按钮必须补齐
        self.assertIn('data-act="fit" title="适配视图"', html)
        self.assertIn('data-guide="moreMenu" title=', html)
        self.assertIn('aria-label="更多"', html)

    def test_tidy_and_settings_keep_large_labels(self):
        """排版模板 / 设置是常用功能：图标化大潮里保留文字且字号放大。"""
        css = (ROOT / "static" / "css" / "canvas-topbar-hub.css").read_text(encoding="utf-8")
        # 两个例外都要用更具体的选择器盖过通用隐藏规则
        self.assertIn('.h3-chip[data-act="tidy"]', css)
        self.assertIn('.h3-chip#topToolsBtn', css)
        self.assertIn('font-size: 14px', css)
        self.assertIn('font-weight: 600', css)
        # 例外规则必须写在图标化隐藏规则之后，否则被通用规则盖掉
        self.assertGreater(css.index('.h3-chip[data-act="tidy"]'),
                           css.index('.h3-top .h3-chip > span { display: none; }'))


if __name__ == "__main__":
    unittest.main()
