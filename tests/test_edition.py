# -*- coding: utf-8 -*-
"""版本能力门的离线用例（标准库 unittest，不启服务、不发请求）。

覆盖：判据是「模块在不在」/ 配置只能关不能开 / 文案与获取方式的来源 /
开源版三个降级点（渠道清单、/doubao 页面、助手类型）。

运行：python tests/test_edition.py
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

TEMP_ROOT = Path(tempfile.mkdtemp(prefix="edition_test_"))
os.environ["SIMPLE_HOME"] = ""
os.environ["SIMPLE_DATA_DIR"] = str(TEMP_ROOT / "data")

from app import channels, config, edition  # noqa: E402


def reset() -> None:
    """清掉 find_spec 的进程内缓存，让每个用例按自己的 mock 重新判。"""
    edition._PRESENT.clear()


class PresenceTests(unittest.TestCase):
    def tearDown(self):
        reset()

    def test_current_checkout_has_doubao(self):
        """开发/内部仓库：豆包模块都在，判可用。"""
        reset()
        self.assertTrue(edition.available("doubao"))

    def test_preview_has_no_gate(self):
        """视频生成预览**不设门**：开源版默认就有，所以它不该出现在能力清单里。

        这一条是行为契约，不是实现细节 —— 一旦有人把 preview 加回 `FEATURES`，
        开源用户会在设置页看到「本版没有视频预览」而实际能跑。
        """
        self.assertNotIn("preview", edition.FEATURES)
        self.assertFalse(edition.available("preview"))
        self.assertNotIn("app.preview_inject", edition.drop_plan(["doubao"])[0])

    def test_missing_module_means_unavailable(self):
        """模块不在 = 不可用。这是整个锁的判据，不能靠配置或密码。"""
        reset()
        with mock.patch.object(edition, "_present", return_value=False):
            self.assertFalse(edition.available("doubao"))

    def test_unknown_feature_is_unavailable(self):
        self.assertFalse(edition.available("no-such-feature"))

    def test_config_cannot_open_what_is_missing(self):
        """`edition.json` 里写 enabled=true 也开不出一个不存在的模块。"""
        reset()
        cfg = TEMP_ROOT / "data" / edition.FILE_NAME
        cfg.parent.mkdir(parents=True, exist_ok=True)
        cfg.write_text(json.dumps({"features": {"doubao": {"enabled": True}}}),
                       encoding="utf-8")
        with mock.patch.object(edition, "_present", return_value=False):
            self.assertFalse(edition.available("doubao"))

    def test_config_can_close(self):
        """内部版想临时关掉一项：写 enabled=false 生效（只做关、不做开）。"""
        reset()
        cfg = TEMP_ROOT / "data" / edition.FILE_NAME
        cfg.parent.mkdir(parents=True, exist_ok=True)
        cfg.write_text(json.dumps({"features": {"doubao": {"enabled": False}}}),
                       encoding="utf-8")
        try:
            self.assertFalse(edition.available("doubao"))
        finally:
            cfg.unlink()

    def test_broken_config_is_ignored(self):
        """配置文件坏了就当没有：不能因为一个手改错的 JSON 把功能锁掉。"""
        reset()
        cfg = TEMP_ROOT / "data" / edition.FILE_NAME
        cfg.parent.mkdir(parents=True, exist_ok=True)
        cfg.write_text("{ not json", encoding="utf-8")
        try:
            self.assertTrue(edition.available("doubao"))
        finally:
            cfg.unlink()


class ShapeTests(unittest.TestCase):
    def tearDown(self):
        reset()

    def test_features_carry_copy_and_how(self):
        """不可用项必须带「怎么拿」：联系方式、说明；获取链接只在显式配置时给。

        体验站已下线（2026-12-12）：`howto()` 不再回落 demo 域名，`url` 默认空 ——
        前端版本门空值不画「获取」行，联系方式（微信）是唯一渠道。
        """
        reset()
        with mock.patch.object(edition, "_present", return_value=False):
            feats = edition.features()
        self.assertTrue(feats, "能力清单不该是空的")
        for name, row in feats.items():
            self.assertEqual(row["available"], False)
            self.assertTrue(row["label"])
            self.assertTrue(row["summary"])
            self.assertTrue(row["detail"])
            how = row["how"]
            self.assertTrue(how.get("contact"), f"{name} 缺联系方式")
            # url 只能来自 distribution.json 的 internal 块显式配置，不许再编一个
            self.assertNotIn("oneops.top", str(how.get("url")),
                             f"{name} 的获取链接还在指体验站")

    def test_available_feature_has_no_how(self):
        """可用项不带 how：内部版不该看见「去哪买内部版」。"""
        reset()
        feats = edition.features()
        self.assertEqual(feats["doubao"]["how"], {})

    def test_howto_survives_missing_distribution(self):
        """读不到分发配置时降级成空字段，而不是把接口带崩。"""
        with mock.patch.dict(sys.modules, {"app.distribution": None}):
            out = edition.howto()
        self.assertIsInstance(out, dict)
        self.assertIn("url", out)


class OpenSourceDegradeTests(unittest.TestCase):
    """模块缺失时那三处必须优雅降级。"""

    def tearDown(self):
        reset()

    def test_channel_list_drops_doubao_row(self):
        """渠道清单不出现豆包：渠道行是「能干活的东西」的清单。"""
        reset()
        with mock.patch.object(edition, "_present", return_value=False):
            self.assertEqual(channels.browser_rows(), [])
            ids = [r["id"] for r in channels.listing(probe=False)["channels"]]
        self.assertNotIn(channels.BROWSER_ID, ids)

    def test_doubao_page_renders_frontend_with_gate(self):
        """`/doubao` 两棵树都渲染前端页，横幅按 /api/edition 判据显示。

        2026-12-13 用户拍板「豆包留前端、提示仅内部版」：后端整块剔掉，
        但前端页随开源版一起发，页面顶部显示说明卡 + 操作禁用。
        """
        reset()
        self.assertTrue((config.STATIC_DIR / "doubao.html").is_file())
        html = (config.STATIC_DIR / "doubao.html").read_text(encoding="utf-8")
        self.assertIn('id="dbGate"', html, "页面要有版本门横幅容器")
        self.assertIn("edition-gate.js", html, "说明卡文案走单一真源")

    def test_web_provider_explains_instead_of_crashing(self):
        """网页版助手在开源包里要给人话，不是 NoneType 异常。"""
        reset()
        from app import agent_providers as ap
        with mock.patch.object(ap, "deepseek_web", None):
            with self.assertRaises(ap.ProviderError) as ctx:
                import asyncio
                asyncio.run(ap.stream({"type": "doubao-web"}, "hi").__anext__())
        self.assertIn("内部版", str(ctx.exception))


class RenderProbeTests(unittest.TestCase):
    """前端那张卡是真渲染出来的，不是拼个字符串就交差（probe_edition_gate.js）。"""

    def test_probe_renders_card_and_page(self):
        node = shutil.which("node") or shutil.which("node.exe")
        if not node:
            self.skipTest("本机没有 node，跳过前端渲染探针")
        probe = ROOT / "tests" / "probe_edition_gate.js"
        out = subprocess.run([node, str(probe)], capture_output=True, text=True,
                             encoding="utf-8", errors="replace", timeout=90)
        self.assertEqual(out.returncode, 0, (out.stdout or "") + (out.stderr or ""))


class SplitRuleTests(unittest.TestCase):
    """两个仓库的边界：内部版进私有库，开源版进公共库（AGENTS §4.5）。

    清单在 `app/edition.py`，这里只验三件事：它跟仓库现状没有漂、关键整块都在里面、
    **视频预览永远不在里面**（12-11 用户拍板：预览随开源版发）。
    """

    def setUp(self):
        self.paths = edition.open_drop_paths()

    def test_every_drop_path_exists(self):
        """清单里每项都得真存在 —— 过期清单会让导出脚本直接失败，不如现在红。"""
        for rel in self.paths:
            target = ROOT / rel.rstrip("/")
            self.assertTrue(target.exists(), f"清单过期：{rel} 在仓库里不存在")

    def test_internal_blocks_are_listed(self):
        """名字里没有 doubao 的两块最容易被漏（它们只服务豆包/网页助手）。"""
        for rel in ("app/doubao/", "app/webchat/", "app/agent_providers/deepseek_web.py",
                    "app/routes_webchat.py", "app/tasks_doubao.py",
                    # 桌面宿主是那套 WebView2 壳的实现，产物 exe 由打包脚本按同一份
                    # 清单跳过 --add-data（否则开源包里会躺一个编好的内部宿主）
                    "desktop/doubao-host/"):
            self.assertIn(rel, self.paths, f"开源树会漏掉 {rel}")

    def test_doubao_frontend_is_kept(self):
        """豆包前端随开源版发（2026-12-13 用户拍板），不能进剔除清单。"""
        for rel in ("static/doubao.html", "static/js/doubao.js", "static/css/doubao.css"):
            self.assertNotIn(rel, self.paths, f"豆包前端不该被剔除：{rel}")

    def test_preview_is_never_dropped(self):
        """视频生成预览是开源版默认能力，谁把它列进剔除清单谁就少一个功能。"""
        self.assertNotIn("preview", " ".join(self.paths))
        self.assertNotIn("app.preview_frames", self.paths)

    def test_open_edits_match_exactly_once(self):
        """改依赖声明靠整行匹配：原文出现次数不是 1 就说明清单该更新了。"""
        for rel, old, _new in edition.open_edits():
            text = (ROOT / rel).read_text(encoding="utf-8")
            self.assertEqual(text.count(old), 1, f"{rel} 里这行出现 {text.count(old)} 次：{old[:40]}")

    def test_no_bare_internal_imports(self):
        """内部版仓里也不许有裸导入：那是开源树起不来的根因，越早红越省事。"""
        bad = _exporter().bare_imports(ROOT)
        self.assertEqual(bad, [], f"这些导入在开源树里会炸：{bad[:5]}")


class PushGuardTests(unittest.TestCase):
    """`pre-push` 真能拦住「把内部版推到公共库」。"""

    def _run(self, remote: str, sha: str):
        sh = shutil.which("sh")
        if not sh:
            self.skipTest("本机没有 sh，跳过钩子用例")
        line = f"refs/heads/dev {sha} refs/heads/dev {sha}\n"
        return subprocess.run(
            [sh, str(ROOT / ".githooks" / "pre-push"), remote, "git@example.invalid:x.git"],
            input=line, capture_output=True, text=True, cwd=str(ROOT), timeout=180,
            encoding="utf-8", errors="replace")

    def test_origin_refuses_internal_tree(self):
        """开源树里没有豆包这回事时，这条跳过硬拦；内部版仓库必须拒。"""
        if not edition.available("doubao"):
            self.skipTest("当前是开源树，没有内部代码可拦")
        sha = subprocess.run(["git", "rev-parse", "HEAD"], cwd=str(ROOT),
                             capture_output=True, text=True).stdout.strip()
        out = self._run("origin", sha)
        self.assertEqual(out.returncode, 1, out.stdout + out.stderr)
        self.assertIn("公共库", out.stderr)

    def test_private_remote_is_not_checked(self):
        """推私有库是默认路径，不该被任何门挡住。"""
        sha = subprocess.run(["git", "rev-parse", "HEAD"], cwd=str(ROOT),
                             capture_output=True, text=True).stdout.strip()
        out = self._run("private", sha)
        self.assertEqual(out.returncode, 0, out.stdout + out.stderr)


def _exporter():
    """把 `scripts/oss_export.py` 当模块加载（它不是包，只能按路径载）。"""
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "oss_export", ROOT / "scripts" / "oss_export.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class OpenTreeDocRefTests(unittest.TestCase):
    """开源树里的「有意缺席」不该被当成死链（AGENTS §4.5）。

    同一份 AGENTS.md 在两种形态下都要能自检：内部版里 `app/doubao/cdp.py` 真实存在，
    开源树里它被清单剔除。若门禁把后者判成「文档引用了不存在的路径」，开源树每次
    自检都红，人就会无视这道门禁；反过来真写错的路径必须还能报出来。
    """

    def setUp(self):
        import importlib.util

        spec = importlib.util.spec_from_file_location(
            "osc_doc", ROOT / "scripts" / "open_source_check.py")
        self.mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.mod)
        self.tmp = Path(tempfile.mkdtemp(prefix="osc_doc_"))
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def _check(self, text: str) -> list[str]:
        page = self.tmp / "AGENTS.md"
        page.write_text(text, encoding="utf-8")
        saved = self.mod.ROOT, self.mod._open_drops
        self.mod.ROOT = self.tmp
        self.mod._open_drops = lambda: ("app/doubao", "tests/test_doubao.py")
        try:
            rep = self.mod.Report()
            self.mod.check_doc_paths([page], rep)
        finally:
            self.mod.ROOT, self.mod._open_drops = saved
        return rep.p1

    def test_drop_list_and_private_dirs_are_not_dead_links(self):
        rows = self._check("见 `app/doubao/cdp.py`、`tests/test_doubao.py`、"
                           "`docs/history/2026-12.md`\n")
        self.assertEqual(rows, [], rows)

    def test_stale_path_still_warns(self):
        rows = self._check("见 `app/nosuchmodule.py`\n")
        self.assertTrue(any("不存在" in row for row in rows), rows)

    def test_drop_list_comes_from_edition(self):
        """清单只能有一份：门禁读 `edition.open_drop_paths()`，不另抄路径。"""
        drops = self.mod._open_drops()
        self.assertTrue(drops, "剔除清单读不到")
        self.assertIn("app/doubao", drops)


class MarkTests(unittest.TestCase):
    """整个包是哪一种：内部版 / 开源版（2026-12-12 用户「开源版要和内部版在界面上
    也要区分清楚」）。

    判据必须跟 `available()` 同源（模块在不在）：`edition.json` 只能关能力、不能
    开能力，所以它也不许把开源包说成内部版 —— 那张卡上写着「内部版」、功能却不
    在这台机器上，比不写更糟。
    """

    def tearDown(self):
        reset()

    def test_this_checkout_is_internal(self):
        reset()
        self.assertTrue(edition.internal())
        pack = edition.mark()
        self.assertEqual(pack["kind"], "internal")
        self.assertEqual(pack["label"], "内部版")
        self.assertTrue(pack["note"])

    def test_missing_modules_report_open(self):
        """模块不在（开源包的形态）→ 开源版；文案不许自己编，仍从 MARK 取。"""
        reset()
        with mock.patch.object(edition, "_present", lambda module: False):
            self.assertFalse(edition.internal())
            pack = edition.mark()
        self.assertEqual(pack["kind"], "open")
        self.assertEqual(pack, edition.MARK["open"])

    def test_config_cannot_claim_internal(self):
        """edition.json 写 enabled=true 也改不出「内部版」：判据只看模块。"""
        reset()
        cfg = TEMP_ROOT / "data" / edition.FILE_NAME
        cfg.parent.mkdir(parents=True, exist_ok=True)
        cfg.write_text(json.dumps({"features": {"doubao": {"enabled": True}}}), encoding="utf-8")
        with mock.patch.object(edition, "_present", lambda module: False):
            self.assertEqual(edition.mark()["kind"], "open")

    def test_mark_returns_a_copy(self):
        """调用方拿到的是一份拷贝：改它不许污染 MARK 表。"""
        reset()
        pack = edition.mark()
        pack["label"] = "随便改"
        self.assertNotEqual(edition.MARK["internal"]["label"], "随便改")


class MarkInjectTests(unittest.TestCase):
    """版本类型怎么落到页面上：`<html data-edition>` + 品牌区徽标（一处注入）。"""

    def setUp(self):
        from app import edition_mark
        self.mark_mod = edition_mark

    def test_brand_badge_and_html_attr(self):
        page = ('<html lang="zh-CN"><head></head><body>'
                '<div class="brand-name">听音</div></body></html>')
        out = self.mark_mod.decorate(page, edition.MARK["internal"])
        self.assertIn('data-edition="internal"', out, "html 上没有版本类型标记")
        self.assertIn('data-edition-label="内部版"', out)
        self.assertIn('<div class="brand-name">听音<i class="ed-badge ed-internal"', out,
                      "品牌名后面没有徽标")
        self.assertIn(">内部版</i>", out)

    def test_canvas_side_name_is_the_other_slot(self):
        """画布页的品牌位叫 `.h3-side-name`（基线不给改，R3），同一个注入点要认。"""
        page = '<html><body><div class="h3-side-name">听音</div></body></html>'
        out = self.mark_mod.decorate(page, edition.MARK["open"])
        self.assertIn('<div class="h3-side-name">听音<i class="ed-badge ed-open"', out)
        self.assertIn('data-edition="open"', out)

    def test_idempotent(self):
        """同一个页面被处理两次，不许叠出两枚徽标/两个属性。"""
        page = '<html><body><div class="brand-name">听音</div></body></html>'
        once = self.mark_mod.decorate(page, edition.MARK["internal"])
        twice = self.mark_mod.decorate(once, edition.MARK["internal"])
        self.assertEqual(once, twice)
        self.assertEqual(twice.count("ed-badge"), 1)

    def test_unknown_kind_leaves_page_alone(self):
        """认不出包类型就原样返回：宁可没有徽标，也不猜一个。"""
        page = '<html><body><div class="brand-name">听音</div></body></html>'
        self.assertEqual(self.mark_mod.decorate(page, {}), page)
        self.assertEqual(self.mark_mod.decorate(page, {"kind": "beta", "label": "测试版"}), page)

    def test_note_is_escaped(self):
        page = '<html><body><div class="brand-name">听音</div></body></html>'
        out = self.mark_mod.decorate(page, {"kind": "internal", "label": "内部版",
                                            "note": '带 <脚本> & "引号"'})
        self.assertIn("&lt;脚本&gt;", out)
        self.assertNotIn("<脚本>", out)


class BadgeStyleTests(unittest.TestCase):
    """样式只有一份，且由统一出口挂进每个页面（不逐个改 HTML）。"""

    def test_style_is_injected_by_the_shared_outlet(self):
        from app import asset_version
        css = ROOT / "static" / "css" / "edition-badge.css"
        self.assertTrue(css.is_file(), "缺少版本类型徽标样式")
        self.assertIn("edition-badge.css", asset_version._BADGE_CSS_TAG)
        # 两个包共用同一份样式：颜色只按 html[data-edition] 走，不按页面走
        text = css.read_text(encoding="utf-8")
        for token in (".ed-badge", ".ed-internal", ".ed-open"):
            self.assertIn(token, text, "样式缺 " + token)


if __name__ == "__main__":
    unittest.main(verbosity=2)
