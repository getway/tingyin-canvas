"""统一侧栏高亮判据（app-nav.js currentId）全页面枚举验收。

2026-12-18 用户反馈「左侧菜单不对」：/studio 高亮落到兜底的「全部画布」。
修完后把每个带侧栏的页面路径都枚举一遍，锁住同类回归——
新页面忘了登记判据时，这里会先红，而不是等用户截图。
"""
import json
import pathlib
import shutil
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent

# 路径 -> 期望高亮的导航 id。接入类页面归「设置」、插件界面归「插件管理」，
# 与 app-nav.js 顶部注释的口径一致。
CASES = {
    "/": "home",
    "/home": "home",
    "/h3": "h3",
    "/h3/some-canvas-id": "h3",
    "/studio": "studio",
    "/studio.html": "studio",
    "/canvas-list.html": "canvas",
    "/canvases": "canvas",
    "/asset-manager.html": "assets",
    "/assets-library": "assets",
    "/apps": "apps",
    "/model-app": "apps",
    "/tasks": "tasks",
    "/messages": "messages",
    "/plugins": "plugins",
    "/plugin/some-app": "plugins",
    "/settings": "settings",
    "/channels": "settings",
    "/doubao": "settings",
    "/internal": "settings",
    "/internal.html": "settings",
    "/comfy-simple": "settings",
    "/xiangongyun": "settings",
    "/model-providers": "settings",
    "/pipelines": "settings",
    "/plugin-roots": "settings",
    "/workflow-exchange": "settings",
    "/workflow-hub": "settings",
    "/param-panel": "settings",
    # /static/<page>.html 别名出口与原页面同高亮
    "/static/studio.html": "studio",
    "/static/home.html": "home",
    "/static/internal.html": "settings",
}


@unittest.skipUnless(shutil.which("node"), "需要 Node")
class AppNavCurrentTests(unittest.TestCase):
    def test_every_page_highlights_its_own_entry(self):
        probe = """
global.window = { self: 1, top: 1 };
global.document = {
  readyState: 'complete',
  getElementById: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
  dispatchEvent: () => {},
  documentElement: { setAttribute: () => {} },
};
global.location = { pathname: '/studio', search: '' };
require(process.argv[1]);
const f = window.__appNav.currentId;
const cases = JSON.parse(process.argv[2]);
const out = {};
for (const p of Object.keys(cases)) out[p] = f(p);
console.log(JSON.stringify(out));
"""
        res = subprocess.run(
            ["node", "-e", probe, str(ROOT / "static/js/app-nav.js"),
             json.dumps(CASES)],
            capture_output=True, text=True, timeout=30, check=True,
        )
        got = json.loads(res.stdout.strip().splitlines()[-1])
        self.assertEqual(got, CASES)


if __name__ == "__main__":
    unittest.main()
