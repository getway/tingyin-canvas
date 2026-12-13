# -*- coding: utf-8 -*-
"""channel_plugins ↔ plugin_v2 的登记关系（标准库，离线，秒级）。

锁两件事：
  ① plugin_v2 一导入，channel_plugins 就拿得到它；登记的是模块对象，所以单测 patch
     `plugin_v2.public_record` 这类属性时，channel_plugins 照样看到；
  ② 没人登记时，装插件直接报错，不做静默降级 —— appid 占用、运行时目录、注册密钥
     少一样都会装出「看起来成功、实际不对」的插件。

运行：python -m unittest tests.test_plugin_v2_binding
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app import channel_plugins, plugin_v2  # noqa: E402
from app.plugin_spec import PluginError  # noqa: E402


class BoundTests(unittest.TestCase):
    """正常进程：plugin_v2 已导入，登记在。"""

    def test_importing_plugin_v2_registers_it(self):
        self.assertIs(channel_plugins._PLUGIN_V2, plugin_v2)

    def test_key_fields_go_through_plugin_v2(self):
        # new_key 的三元组是（明文, 环境变量名, 哈希）；注册表里只留后两项，不含明文。
        self.assertEqual(channel_plugins._key_fields(("<plain>", "SIMPLE_PLUGIN_KEY_DEMO", "deadbeef")),
                         {"key_env": "SIMPLE_PLUGIN_KEY_DEMO", "key_hash": "deadbeef", "key_issued": True})
        self.assertEqual(channel_plugins._key_fields(None),
                         {"key_env": "", "key_hash": "", "key_issued": False})

    def test_patching_plugin_v2_attribute_is_seen(self):
        with mock.patch.object(plugin_v2, "public_record", return_value={"patched": True}) as hit:
            self.assertEqual(channel_plugins._key_fields(("<plain>", "SIMPLE_PLUGIN_KEY_DEMO", "deadbeef")),
                             {"patched": True})
        hit.assert_called_once_with("SIMPLE_PLUGIN_KEY_DEMO", "deadbeef")


class UnboundTests(unittest.TestCase):
    """把登记清掉，模拟「这个进程没加载 plugin_v2」。"""

    def setUp(self) -> None:
        self._saved = channel_plugins._PLUGIN_V2
        channel_plugins._PLUGIN_V2 = None
        self.addCleanup(setattr, channel_plugins, "_PLUGIN_V2", self._saved)

    def test_key_fields_raises_instead_of_returning_empty(self):
        with self.assertRaises(PluginError):
            channel_plugins._key_fields(("<plain>", "SIMPLE_PLUGIN_KEY_DEMO", "deadbeef"))

    def test_commit_raises_before_touching_anything(self):
        mf = {"id": "demo", "name": "demo", "version": "1.0", "protocol": "rest"}
        with mock.patch.object(channel_plugins, "write_registry") as write:
            with self.assertRaises(PluginError):
                channel_plugins.commit(mf, Path("does-not-exist.zip"), "sha")
        write.assert_not_called()


if __name__ == "__main__":
    unittest.main(verbosity=2)
