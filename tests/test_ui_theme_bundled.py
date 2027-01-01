# -*- coding: utf-8 -*-
"""新版 UI 内置集成（0.3.26）离线用例。

口径（AGENTS §8.5）：ui-theme 随主干 bundled-extensions 默认加载到所有版本，
manifest 不带 internal tier；九套新主题全版本开放无锁（原始主题回退），
新用户默认简约深 + 框体氛围「✨ 星光流萤」（旧 off 一次性迁移）；无 demo 试用。
服务级断言走子进程隔离 env（同 oss_export 冒烟），不污染同进程其它用例。
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BUNDLED = ROOT / "bundled-extensions" / "ui-theme"
OPEN_THEMES = ["minimal-dark", "minimal-light", "anime", "cyber", "forest",
               "ocean", "sakura", "retro", "aurora"]
DEFAULT_THEME = "minimal-dark"
DEFAULT_BOX_FX = "aurora"

PROBE = """
import json
from app import edition, main
from fastapi.testclient import TestClient
with TestClient(main.app, base_url='http://127.0.0.1:3999') as c:
    exts = c.get('/api/extensions')
    assert exts.status_code == 200, exts.text
    ui = c.get('/api/extensions/ui')
    assert ui.status_code == 200, ui.text
    print(json.dumps({
        'pack': edition.mark()['kind'],
        'extensions': [
            {k: e.get(k) for k in ('id', 'version', 'tier', 'edition_tier', 'enabled', 'status')}
            for e in exts.json().get('extensions', [])
        ],
        'ui_manifest': ui.text,
        'home_html': c.get('/').text,
    }))
"""


def _probe(extra_env: dict[str, str]) -> dict:
    home = Path(tempfile.mkdtemp(prefix="ui-theme-test-"))
    env = {k: v for k, v in os.environ.items()
           if k not in ("PYTHONPATH", "SIMPLE_EXT_DIRS", "SIMPLE_EDITION",
                        "SIMPLE_EXT_DISABLE")}
    env.update({
        "SIMPLE_HOME": str(home),
        "SIMPLE_DATA_DIR": str(home / "data"),
        # 只验主干 bundled，不让同级插件仓/其它扩展掺进来改判据
        "SIMPLE_EXT_AUTODISCOVER": "0",
    })
    env.update(extra_env)
    out = subprocess.run([sys.executable, "-c", PROBE], cwd=str(ROOT), env=env,
                         capture_output=True, text=True, timeout=180)
    if out.returncode != 0:
        raise AssertionError("服务探针失败：\n" + (out.stderr or out.stdout)[-2000:])
    return json.loads(out.stdout.strip().splitlines()[-1])


class BundledUiThemeStaticTests(unittest.TestCase):
    def test_bundled_manifest_is_builtin_not_internal(self):
        mf = json.loads((BUNDLED / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(mf["id"], "ui-theme")
        self.assertEqual(mf["version"], "0.3.26")
        self.assertNotIn("edition_tier", mf)          # 不能把开源版误判内部版
        self.assertNotEqual(mf.get("tier"), "internal")
        self.assertIn("内置", mf["name"])
        for rel in ("static/css/ui-modern.css", "static/css/ui-modern-pages.css",
                    "static/css/ui-theme-canvas.css", "static/css/ui-widgets.css",
                    "static/js/ui-modern.js", "static/js/ui-perf.js",
                    "static/js/ui-widgets.js", "static/js/ui-theme-early.js",
                    "ui_theme_ext/__init__.py",
                    "WIDGETS.md", "examples/hello-widget/hello-widget.js"):
            self.assertTrue((BUNDLED / rel).is_file(), rel)
        init = (BUNDLED / "ui_theme_ext/__init__.py").read_text(encoding="utf-8")
        self.assertIn('tag="内置"', init)
        self.assertNotIn("只给内部版", init)
        # 0.3.23 首帧防闪：引导脚本必须走 head 同步槽（放尾部 defer 会先画旧模板）
        self.assertIn('ctx.script("js/ui-theme-early.js", pages=("*",), defer=False, head=True)', init)
        self.assertIn("九主题全版本开放", init)

    def test_all_nine_themes_open_and_no_demo(self):
        js = (BUNDLED / "static/js/ui-modern.js").read_text(encoding="utf-8")
        m = re.search(r"var OPEN_THEMES = \[([^\]]+)\]", js)
        self.assertIsNotNone(m)
        self.assertEqual(re.findall(r"'([\w-]+)'", m.group(1)), OPEN_THEMES)
        self.assertIn("theme: '%s'" % DEFAULT_THEME, js)   # 新用户默认简约深
        self.assertIn("boxFx: '%s'" % DEFAULT_BOX_FX, js)  # 框体氛围默认星光流萤
        self.assertIn("if (!themeAllowed(cfg.theme)) cfg.theme = '%s';" % DEFAULT_THEME, js)
        self.assertIn("unlocked: true,", js)
        self.assertNotIn("editionInternal()", js)
        self.assertNotIn("DEMO_THEME", js)
        self.assertNotIn("trial-badge", js)

        reg = (ROOT / "static/js/theme-registry.js").read_text(encoding="utf-8")
        opened = re.findall(r"\{ key: '([\w-]+)'[^}]*open: true", reg)
        # 注册表用 aurora-ui 作键，插件内部映射为 aurora
        self.assertEqual([k.replace("aurora-ui", "aurora") for k in opened], OPEN_THEMES)
        self.assertNotIn("tier: 'internal'", reg)
        self.assertNotIn("demo:", reg)

        early = (BUNDLED / "static/js/ui-theme-early.js").read_text(encoding="utf-8")
        self.assertIn("首帧不做主题回退", early)
        self.assertNotIn("h.getAttribute('data-edition') !== 'internal'", early)
        self.assertIn("cfg.boxFx || 'aurora'", early)

        modal = (ROOT / "static/js/settings-modal.js").read_text(encoding="utf-8")
        self.assertIn("var canUse = unlocked || t.open;", modal)
        self.assertIn("return true; /* 全版本九主题开放，不设内部版锁 */", modal)
        self.assertNotIn("smDemoTrialCss", modal)     # demo 试用样式注入已删
        self.assertNotIn("studio-skills", modal)      # 创作台 Skills 设置项已删

    def test_home_google_overrides_banner_hidden_hub(self):
        # 极简/谷歌式首页隐藏 .banner-wrap 时，绝不能同时让 home-banner.js 的
        # view=banner 偏好把 #homeHubWrap 设成 hidden（否则两者皆隐、上方留白）。
        banner_js = (ROOT / "static/js/home-banner.js").read_text(encoding="utf-8")
        self.assertIn("classList.contains('ui-home-google')", banner_js)
        modern_js = (BUNDLED / "static/js/ui-modern.js").read_text(encoding="utf-8")
        self.assertIn("hubBox.hidden = false;", modern_js)
        pages_css = (BUNDLED / "static/css/ui-modern-pages.css").read_text(encoding="utf-8")
        self.assertIn("html.ui-home-google .home-hub-wrap[hidden]{display:block!important}", pages_css)

    def test_pet_context_menu_and_new_styles(self):
        modern_js = (BUNDLED / "static/js/ui-modern.js").read_text(encoding="utf-8")
        self.assertIn("petSize: 96", modern_js)
        self.assertIn("openPetCtxMenu", modern_js)
        self.assertIn("uiPetCtxMenu", modern_js)
        for kind in ("capy", "shiba", "dino", "dragon", "owl", "ghost", "astro", "cybercat", "bear", "jelly"):
            self.assertIn(f"{kind}:", modern_js)
        modern_css = (BUNDLED / "static/css/ui-modern.css").read_text(encoding="utf-8")
        self.assertIn("#uiPetCtxMenu", modern_css)
        self.assertIn('data-pet-frame="neon"', modern_css)

    def test_pet_ctx_menu_never_covers_pet(self):
        """右键快捷菜单不能盖住宠物：按宠物矩形选右/左/上/下空位，调大小切形象时跟随。"""
        modern_js = (BUNDLED / "static/js/ui-modern.js").read_text(encoding="utf-8")
        self.assertIn("function placePetCtxMenu(prefer)", modern_js)
        self.assertIn("function petCtxRects()", modern_js)
        self.assertIn("placePetCtxMenu();\n  }", modern_js)            # 打开时按宠物位置摆放
        self.assertNotIn("clientX + 8", modern_js)                      # 旧逻辑：贴着鼠标点，会压宠物
        self.assertIn("placePetCtxMenu(petCtxSide)", modern_js)         # 调大小/切形象后重新摆
        self.assertIn("applyPetPosAndMenu", modern_js)

    def test_pet_position_clamps_on_render_and_resize(self):
        """窗口缩小/缩放时，之前拖过位置的团团必须夹回当前可视区，绝不能掉出屏幕。"""
        modern_js = (BUNDLED / "static/js/ui-modern.js").read_text(encoding="utf-8")
        self.assertIn("function applyPetPos()", modern_js)
        self.assertIn("addEventListener('resize', applyPetPos", modern_js)
        self.assertIn("if (cfg.petPos) {\n      applyPetPos();", modern_js)

    def test_home_hub_lightbox_and_asset_capture_payload(self):
        hub_js = (ROOT / "static/js/home-hub.js").read_text(encoding="utf-8")
        self.assertIn("function openLightbox(", hub_js)
        self.assertIn("function buildAssetGenPayload(", hub_js)
        self.assertIn("prompt: res.prompt || ''", hub_js)
        self.assertIn("data-live-zoom", hub_js)
        hub_css = (ROOT / "static/css/home-hub.css").read_text(encoding="utf-8")
        self.assertIn(".hub-lb{", hub_css)

    def test_music_tab_removed_from_mode_row(self):
        """音乐生成本版本停用：新版 UI 模式行不得再出现「音乐」入口。"""
        modern_js = (BUNDLED / "static/js/ui-modern.js").read_text(encoding="utf-8")
        self.assertIn(
            "[['agent','Agent'],['image','图片'],['video','视频'],['audio','音频'],['canvas','画布']]",
            modern_js)
        self.assertNotIn("['music','音乐']", modern_js)

    def test_theme_syncs_across_tabs_and_iframes(self):
        """别的标签页/设置 iframe 改主题：新主题间热切换，跨原始主题才刷新。"""
        modern_js = (BUNDLED / "static/js/ui-modern.js").read_text(encoding="utf-8")
        self.assertIn("window.addEventListener('storage', function (e) {", modern_js)
        self.assertIn("if (e.key !== KEY || !e.newValue) return;", modern_js)
        self.assertIn("if (crossOrig) { location.reload(); return; }", modern_js)
        self.assertNotIn("'petPos'", modern_js.split("var SYNC_KEYS")[1].split("];")[0])

    def test_logo_follows_every_theme_and_home_latest_for_old(self):
        """2026-12-27：Logo 随主题统一（老主题也换色）+ 首页最新谷歌式布局老主题同样适配。

        背景：老主题（原始主题 + 画布老皮肤）此前跳过 Logo 注入、退回旧模板首页；
        新主题里 minimal-light 白芯片蓝声波与其他主题不统一。三处口径必须一致。
        """
        modern_js = (BUNDLED / "static/js/ui-modern.js").read_text(encoding="utf-8")
        # 原始主题也注入 Logo（不再 if (!orig) applyLogo）
        self.assertIn("applyLogo(themeChanged);\n    lastTheme = cfg.theme;", modern_js)
        self.assertNotIn("if (!orig) applyLogo(themeChanged)", modern_js)
        # 老主题配色从老皮肤变量 / canvas-themes.css 的 --ct-logo-* 取
        self.assertIn("function oldAccent()", modern_js)
        self.assertIn("cfg.theme === 'original'", modern_js.split("function logoColors()")[1][:400])
        self.assertIn("--ct-logo-a", modern_js)
        # 最新首页对所有主题（含原始主题）生效
        self.assertIn("homeMinimal();\n    setTimeout(homeMinimal, 600);", modern_js)
        self.assertIn("homeMinimal();\n    setTimeout(homeMinimal, 600);\n    if (!isOriginal()) { syncBoxFxDecor();", modern_js)
        early = (BUNDLED / "static/js/ui-theme-early.js").read_text(encoding="utf-8")
        self.assertIn("var p = location.pathname;", early)
        self.assertIn("h.classList.add('ui-home-minimal', 'ui-home-google');", early)
        self.assertNotIn("if (!orig) {\n    var p = location.pathname;", early)
        # 老皮肤 logo 变量 + 统一旧主题 logo 规则；新 UI 主题由 .ui-logo-host 接管
        ct = (ROOT / "static/css/canvas-themes.css").read_text(encoding="utf-8")
        for tok in ("--ct-logo-a", "--ct-logo-b", "--ct-logo-glow"):
            self.assertIn(tok, ct)
        self.assertIn('html[data-h3-theme] .brand-logo,\nhtml[data-h3-theme] #h3app .h3-logo{', ct)
        css = (BUNDLED / "static/css/ui-modern.css").read_text(encoding="utf-8")
        self.assertIn('html[data-ui-theme]:not([data-ui-theme="original"]) .ui-logo-host{', css)
        self.assertIn('html[data-ui-theme="original"] .ui-logo-host{', css)
        self.assertIn("linear-gradient(150deg,var(--ui-accent),var(--ui-accent-2))", css)
        # 新主题 logo 统一：不再有 minimal-light 白芯片 / minimal-dark 深色芯片的特例
        self.assertNotIn('html[data-ui-theme="minimal-light"] .ui-logo-host{', css)
        self.assertNotIn('html[data-ui-theme="minimal-dark"] .ui-logo-host{', css)
        self.assertNotIn('html:is([data-ui-theme="cyber"]', css)


class BundledUiThemeServiceTests(unittest.TestCase):
    def test_open_edition_loads_bundled_ui_but_stays_open(self):
        got = _probe({})
        self.assertEqual(got["pack"], "open")
        rows = {e["id"]: e for e in got["extensions"]}
        self.assertIn("ui-theme", rows)
        self.assertEqual(rows["ui-theme"]["version"], "0.3.26")
        self.assertEqual(rows["ui-theme"]["status"], "loaded")
        self.assertTrue(rows["ui-theme"]["enabled"])
        self.assertNotIn(rows["ui-theme"]["tier"], ("internal", "pro"))
        self.assertIn("ui-modern.js", got["ui_manifest"])   # 默认加载新版 UI
        head = got["home_html"].split("</head>", 1)[0]
        self.assertIn('/ext/ui-theme/static/js/ui-theme-early.js', head)
        self.assertNotIn('ui-theme-early.js', got["home_html"][len(head):])
        self.assertNotRegex(head, r'ui-theme-early\.js[^>]* defer')

    def test_cloud_edition_loads_bundled_ui_and_stays_cloud(self):
        got = _probe({"SIMPLE_EDITION": "cloud"})
        self.assertEqual(got["pack"], "cloud")
        self.assertIn("ui-theme", {e["id"] for e in got["extensions"]})

    def test_ext_disable_keeps_oss_smoke_clean(self):
        # oss_export 断言 extensions == []：禁用扩展时仍成立
        got = _probe({"SIMPLE_EXT_DISABLE": "1"})
        self.assertEqual(got["pack"], "open")
        self.assertEqual(got["extensions"], [])


if __name__ == "__main__":
    unittest.main()
