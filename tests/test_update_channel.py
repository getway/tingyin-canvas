# -*- coding: utf-8 -*-
"""更新通道：GitHub Release 兜底、三版区分、插件小版、回滚提示。"""
import os
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
os.environ.setdefault("SIMPLE_HOME", "/tmp/tingyin-update-test")

from app import config, edition, ext, update_check, update_manifest  # noqa: E402

SHA = "a" * 64
GH = {"tag_name": "v0.3.1", "body": "notes", "html_url": "https://example.invalid/r",
      "assets": [
          {"name": "tingyin-0.3.1-open-setup.exe", "size": 10,
           "digest": f"sha256:{SHA}", "browser_download_url": "https://example.invalid/open.exe"},
          {"name": "tingyin-0.3.1-internal-setup.exe", "size": 10,
           "digest": f"sha256:{'b' * 64}", "browser_download_url": "https://example.invalid/in.exe"}]}


class UpdateChannelTests(unittest.TestCase):
    def test_github_assets_parsed_with_digest(self):
        files = update_manifest.files_of(GH)
        self.assertEqual(len(files), 2)
        self.assertEqual(files[0]["sha256"], SHA)
        self.assertEqual(files[0]["edition"], "open")
        self.assertEqual(update_manifest.primary_direct(files),
                         "https://example.invalid/open.exe")

    def test_other_edition_filtered(self):
        with mock.patch.object(edition, "mark", return_value={"kind": "open"}):
            rows = update_manifest.order_by_edition(update_manifest.files_of(GH))
        self.assertEqual([r["edition"] for r in rows], ["open"])
        with mock.patch.object(edition, "mark", return_value={"kind": "cloud"}):
            self.assertEqual(update_manifest.order_by_edition(
                update_manifest.files_of(GH)), [])

    def test_cloud_mark_from_env(self):
        with mock.patch.dict(os.environ, {"SIMPLE_EDITION": "cloud"}):
            self.assertEqual(edition.mark()["kind"], "cloud")

    def test_fallback_to_github_when_hub_down(self):
        def fake(url, timeout):
            return (update_check.OK, GH) if "github" in url else (
                update_check.UNREACHABLE, "连不上")
        with mock.patch.object(update_check, "_fetch", side_effect=fake), \
                mock.patch.object(config, "UPDATE_URL", "https://hub.invalid/latest"), \
                mock.patch.object(config, "UPDATE_FALLBACK_URL",
                                  "https://api.github.com/x/releases/latest"):
            data = update_check._payload(current="0.3.0")
        self.assertTrue(data["available"])
        self.assertEqual(data["source"], "github")
        self.assertIn("回滚", data["rollback_hint"])

    def test_plugin_patch_hint_only_when_declared_newer(self):
        installed = [{"id": "ui-theme", "name": "UI", "version": "0.3.0",
                      "release_version": "0.3.0"}]
        with mock.patch.object(ext.registry, "list_extensions", return_value=installed):
            self.assertEqual(update_check._plugin_updates([], "0.3.5"), [])
            ups = update_check._plugin_updates(
                [{"id": "ui-theme", "name": "UI", "version": "0.3.2",
                  "url": "", "sha256": ""}], "0.3.1")
        self.assertEqual(ups[0]["latest"], "0.3.2")


if __name__ == "__main__":
    unittest.main()
