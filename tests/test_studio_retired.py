# -*- coding: utf-8 -*-
"""AI 创作台下线断言：无入口、无路由，旧地址明确不可用。

下线口径（功能下线属预期变更）：
  - 页面 /studio、/studio.html 与静态别名 /static/studio.html 回 410；
  - /api/studio/* 路由已注销（routes_studio_projects 不再挂载），回 404；
  - 侧栏导航、主页 hub chip、画布顶栏均无创作台入口；
  - /api/status 的 features 不再含 ai-studio。
后端 studio 模块文件与用户数据保留不删（只断入口与路由）。
注意 routes_studio 是 AI 应用工厂（/api/apps/studio/*，apps 页向导），
与创作台无关，不在下线范围——features 仍含 app-studio 锁住这一点。
"""
from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

# 测试绝不碰用户数据：import app 前把数据根指向临时目录（同 test_tela_studio 口径）。
_TEMP_ROOT = Path(tempfile.mkdtemp(prefix="studio-retired-test-"))
os.environ.setdefault("SIMPLE_HOME", str(_TEMP_ROOT))
os.environ.setdefault("SIMPLE_DATA_DIR", str(_TEMP_ROOT / "data"))
os.environ.setdefault("SIMPLE_ASSET_DIR", str(_TEMP_ROOT / "assets"))
os.environ.setdefault("SIMPLE_LOG_DIR", str(_TEMP_ROOT / "logs"))

from fastapi.testclient import TestClient  # noqa: E402

from app.main import app  # noqa: E402


class StudioRetiredRouteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.client = TestClient(app, base_url="http://127.0.0.1", raise_server_exceptions=False)

    def test_studio_pages_are_gone(self):
        for path in ("/studio", "/studio.html", "/static/studio.html"):
            res = self.client.get(path)
            self.assertEqual(res.status_code, 410, path)
            self.assertIn("已下线", res.text, path)

    def test_studio_api_is_unregistered(self):
        for method, path in (
            ("GET", "/api/studio/bootstrap"),
            ("GET", "/api/studio/projects"),
            ("POST", "/api/studio/projects"),
            ("GET", "/api/studio/skills"),
            ("GET", "/api/studio/by-canvas/some-canvas"),
        ):
            res = self.client.request(method, path)
            self.assertEqual(res.status_code, 404, f"{method} {path}")

    def test_status_features_drop_ai_studio_keep_app_studio(self):
        res = self.client.get("/api/status")
        self.assertEqual(res.status_code, 200)
        features = res.json()["features"]
        self.assertNotIn("ai-studio", features)
        # 应用工厂不是创作台：不许顺手下线
        self.assertIn("app-studio", features)


class StudioRetiredEntryTests(unittest.TestCase):
    def _read(self, rel: str) -> str:
        return (ROOT / rel).read_text(encoding="utf-8", errors="replace")

    def test_no_user_entries(self):
        nav = self._read("static/js/app-nav.js")
        self.assertNotIn("AI 创作台", nav)
        self.assertNotIn("'/studio'", nav)
        home = self._read("static/home.html")
        self.assertNotIn('href="/studio"', home)
        self.assertNotIn("AI 创作台", home)
        hub = self._read("static/js/home-hub.js")
        self.assertNotIn("AI 创作台", hub)
        h3 = self._read("static/h3.html")
        self.assertNotIn("canvas-studio-return", h3)
        touch = self._read("static/js/canvas-touch.js")
        self.assertNotIn("#studioReturnBtn", touch)


if __name__ == "__main__":
    unittest.main()
