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

from app import comfy, routes_update  # noqa: E402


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


class SystemStatsFallbackTests(unittest.TestCase):
    """默认执行端连不上时，系统状态要退到池里在线的那台（2026-12-12 WinError 10061）。

    不真连机器：venv 里的 httpx 只在 comfy.alive / system_snapshot 两处被调用，
    这里把它们和渠道注册表都换成假数据，只验「选哪台、带没带 node、错误时说什么」。
    """

    LOCAL = "builtin.comfyui:local"
    CLOUD = "builtin.comfyui:cloud"

    def setUp(self):
        self.nodes = [
            {"key": self.LOCAL, "label": "本机 ComfyUI", "url": "http://127.0.0.1:8188"},
            {"key": self.CLOUD, "label": "仙宫云1", "url": "https://remote.example"},
        ]
        self.targets = {self.LOCAL: {"base": "http://127.0.0.1:8188"},
                        self.CLOUD: {"base": "https://remote.example"}}
        self.reg = {"default": "ch-local",
                    "channels": [{"id": "ch-local", "nodes": [self.LOCAL]},
                                 {"id": "ch-1", "nodes": [self.CLOUD]}]}

    def _setup(self, alive_keys):
        def node_target(key):
            return self.targets[key]

        def is_alive(target, timeout=1.5):
            return any(self.targets[k] == target for k in alive_keys)

        self.alive_patch = mock.patch.object(routes_update.comfy, "alive", side_effect=is_alive)
        self.snap_patch = mock.patch.object(
            routes_update.comfy, "system_snapshot",
            side_effect=lambda target=None: (
                {"ok": True, "device": "cuda:0", "vram": {"used_mb": 1},
                 "ram": {"used_mb": 2}, "versions": {}, "os": "linux"}
                if target and target.get("base") == "https://remote.example"
                else {"ok": False, "reason": "读取系统状态失败：WinError 10061"}))
        self.alive_patch.start()
        self.snap_patch.start()
        self.addCleanup(self.alive_patch.stop)
        self.addCleanup(self.snap_patch.stop)
        patches = [
            mock.patch.object(routes_update.channels, "load", return_value=self.reg),
            mock.patch.object(routes_update.channels, "available_nodes", return_value=self.nodes),
            mock.patch.object(routes_update, "_node_target", side_effect=node_target),
            mock.patch.object(routes_update.channel_plugins, "resolve",
                              return_value={"base": "http://127.0.0.1:8188"}),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def test_default_dead_falls_back_to_live_endpoint(self):
        self._setup({self.CLOUD})
        out = routes_update.read_system_stats(node="")
        self.assertTrue(out["ok"], out)
        self.assertEqual(out["node"], self.CLOUD)
        self.assertEqual(out["node_label"], "仙宫云1")
        self.assertEqual(out["device"], "cuda:0")

    def test_explicit_node_never_falls_back(self):
        self._setup({self.CLOUD})
        out = routes_update.read_system_stats(node=self.LOCAL)
        self.assertFalse(out["ok"])
        self.assertEqual(out["node"], self.LOCAL)
        self.assertEqual(out["reason"], "读取系统状态失败：WinError 10061")

    def test_all_dead_keeps_the_real_reason(self):
        self._setup(set())
        out = routes_update.read_system_stats(node="")
        self.assertFalse(out["ok"])
        self.assertIn("WinError 10061", out["reason"])

    def test_default_endpoint_is_not_probed_twice(self):
        """渠道默认与池内节点同地址时只读一次，避免 5s 轮询放大成两次超时。"""
        probes = []

        def is_alive(target, timeout=1.5):
            probes.append(target.get("base") if target else "default")
            return False

        for p in (mock.patch.object(routes_update.channels, "load", return_value=self.reg),
                  mock.patch.object(routes_update.channels, "available_nodes", return_value=self.nodes),
                  mock.patch.object(routes_update, "_node_target",
                                    side_effect=lambda key: self.targets[key]),
                  mock.patch.object(routes_update.channel_plugins, "resolve",
                                    return_value={"base": "http://127.0.0.1:8188"}),
                  mock.patch.object(routes_update.comfy, "alive", side_effect=is_alive),
                  mock.patch.object(routes_update.comfy, "system_snapshot",
                                    return_value={"ok": False, "reason": "连接被拒"})):
            p.start()
            self.addCleanup(p.stop)
        routes_update.read_system_stats(node="")
        self.assertEqual(probes, ["http://127.0.0.1:8188", "https://remote.example"])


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
        self.assertIn('comfy.alive(', src, "默认机死了要能探到在线执行端")

    def test_fallback_endpoint_is_shown_and_reused_for_free(self):
        """读数退到远端时，浮层要说清是哪台；清理显存也打同一台。"""
        js = (ROOT / "static" / "js" / "canvas-topbar-hub.js").read_text(encoding="utf-8")
        self.assertIn("node_label", js, "浮层没显示当前读数的执行端")
        self.assertIn("'执行端'", js, "读不到 label 时也要有一个默认称呼")
        self.assertIn("node: (stats && stats.node) || ''", js,
                      "清理显存没带 node，会退回默认机、与读数不是同一台")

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

    def test_sys_readout_is_one_dot_on_sidebar_top(self):
        """系统读数收成侧栏顶部**一颗**小钮，悬停出趋势浮层（2026-12-13 第三轮口径）。

        形态演进：贴在 `#side` 底部的一条文字条 → 侧栏顶部三颗（显存/内存/渠道）→
        现在一颗。用户原话「这个监控只保留一个，其他都一样的」：三颗点开的是同一份
        「系统 · 实时」浮层，内容逐字相同，等于三个入口一份内容。
        一颗仍要读三件事：细条=显存、圆点=执行端在不在、浮层里=内存/规格/渠道。
        """
        js = (ROOT / "static" / "js" / "canvas-topbar-hub.js").read_text(encoding="utf-8")
        css = (ROOT / "static" / "css" / "canvas-topbar-hub.css").read_text(encoding="utf-8")
        # 挂点在侧栏顶部（品牌行右侧），不再贴 #side 末尾
        self.assertIn(".h3-side-top", js, "读数簇该挂在侧栏顶部")
        self.assertIn("top.appendChild(sysBar)", js)
        self.assertNotIn("side.appendChild(sysBar)", js, "老形态（贴侧栏底部）不许回来")
        self.assertNotIn(".h3-side-sys {", css, "老读数条样式已撤")
        # 一颗小钮 + 悬停出详情；浮层里的清理键还在
        self.assertIn("hubSysBtn", js)
        self.assertIn("hubFreeBtn", js, "浮层里的「清理显存」不能跟着按钮一起被删")
        for gone in ("hubRamBtn", "hubChanBtn"):
            self.assertNotIn(gone, js, "三颗入口已合并，别再拆回来：" + gone)
        self.assertIn("pointerenter", js, "用户要的是「鼠标放上去就能看」")
        # 一颗钮仍要表达三件事：显存细条、是否离线、执行端在线圆点
        self.assertIn("h3-sys-bar", js)
        self.assertIn("h3-sys-dot-live", js)
        self.assertIn("is-offline", js)
        self.assertIn("'（悬停看趋势）'", js, "一颗钮的 title 要把显存/内存/执行端都写出来")
        # 趋势：页面自己采样（后端不存历史），折线按本段最大最小自适应
        self.assertIn("function pushHist(", js)
        self.assertIn("function spark(", js)
        # 多渠道：ComfyUI 之外还要列外部 API / 本机浏览器，ComfyUI 没开也不能整块消失
        self.assertIn("/api/exec-channels", js, "多渠道读的是渠道清单")
        self.assertIn("function chanHtml(", js)
        self.assertIn("'本机浏览器'", js)
        self.assertIn("'外部 API'", js)
        self.assertIn("is-off", js, "读不到显存时该是灰掉而不是整块消失")
        # 浮层仍挂 body（侧栏 overflow:hidden，挂里面会被裁）
        self.assertIn("appendChild(pop)", js, "浮层必须挂 body，不能挂 overflow:hidden 的侧栏")
        self.assertIn(".h3-sys-dots {", css)
        self.assertIn("position: fixed", css)
        # 圆点配色挂在钮自身（合并后不再有 .h3-sys-dot-chan 这一层）
        self.assertIn(".h3-sys-dot-btn.is-on .h3-sys-dot-live", css)
        self.assertNotIn(".h3-sys-dot-chan", css, "三颗形态的残留选择器该清掉")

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
