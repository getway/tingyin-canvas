# -*- coding: utf-8 -*-
"""鉴权校验缓存（`app/auth_guard.py` 的 `_OK`）。

**为什么值得单独一组用例**：HTTP Basic 是浏览器给**每个请求**都带同一个头，
首页 88 个静态资源就是 88 次 `check()`，每次 20 万轮 PBKDF2（实测单次 72ms，
光算密码首屏就得 6 秒以上）。缓存是这条链路上唯一的性能开关，坏掉的后果分三类：

1. 命中率归零 —— 每请求照算，首屏回到 6 秒（性能回归，肉眼可见但没人报错）；
2. 改密码后旧凭据还能进 —— 安全回归，最危险，所以 update / reset 必须清表；
3. 表没有上限 —— 长跑进程的内存泄漏。

数据隔离：`config.DATA_DIR` 指向临时目录，`auth.json` 住在那里，跑完删掉。
"""
from __future__ import annotations

import base64
import os
import pathlib
import shutil
import tempfile
import unittest
from unittest import mock

from app import auth_guard, config


def basic(user: str, password: str) -> str:
    raw = base64.b64encode(f"{user}:{password}".encode("utf-8")).decode("ascii")
    return "Basic " + raw


class AuthCacheTests(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="auth-cache-"))
        self._dir = mock.patch.object(config, "DATA_DIR", self.tmp)
        self._dir.start()
        self._env = mock.patch.dict(os.environ,
                                    {"SIMPLE_AUTH_DISABLED": "", "SIMPLE_API_KEYS": ""})
        self._env.start()
        auth_guard.forget_ok()
        auth_guard.update({"username": "u", "password": "pass1234", "enabled": True})

    def tearDown(self):
        auth_guard.forget_ok()
        self._env.stop()
        self._dir.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_correct_password_passes(self):
        self.assertTrue(auth_guard.check(basic("u", "pass1234")))
        self.assertFalse(auth_guard.check(basic("u", "wrong")))

    def test_same_header_only_derives_once(self):
        """88 个静态资源共用一条缓存：第二个请求起不许再算 PBKDF2。"""
        header = basic("u", "pass1234")
        calls = []
        real = auth_guard._derive

        def counting(password, salt, rounds):
            calls.append(1)
            return real(password, salt, rounds)

        with mock.patch.object(auth_guard, "_derive", counting):
            for _ in range(20):
                self.assertTrue(auth_guard.check(header))
        self.assertEqual(len(calls), 1, "同一串头被算了 %d 次，缓存没生效" % len(calls))

    def test_wrong_password_never_cached(self):
        header = basic("u", "nope")
        with mock.patch.object(auth_guard, "_derive", wraps=auth_guard._derive) as spy:
            self.assertFalse(auth_guard.check(header))
            self.assertFalse(auth_guard.check(header))
        self.assertEqual(spy.call_count, 2, "失败的凭据不许进缓存（会把爆破变成零成本）")

    def test_password_change_kills_old_header(self):
        old = basic("u", "pass1234")
        self.assertTrue(auth_guard.check(old))
        auth_guard.update({"password": "newpass99"})
        self.assertFalse(auth_guard.check(old), "改密码后旧密码必须立刻失效")
        self.assertTrue(auth_guard.check(basic("u", "newpass99")))

    def test_reset_kills_cache(self):
        header = basic("u", "pass1234")
        self.assertTrue(auth_guard.check(header))
        auth_guard.reset()
        self.assertFalse(auth_guard.check(header), "删掉 auth.json 后旧头不许再命中")

    def test_expiry_recomputes(self):
        header = basic("u", "pass1234")
        with mock.patch.object(auth_guard, "OK_TTL", 0.0):
            with mock.patch.object(auth_guard, "_derive", wraps=auth_guard._derive) as spy:
                self.assertTrue(auth_guard.check(header))
                self.assertTrue(auth_guard.check(header))
            self.assertEqual(spy.call_count, 2, "TTL 过期后必须重算")

    def test_table_is_bounded(self):
        for i in range(auth_guard.OK_MAX * 2):
            auth_guard._ok_put("k%d" % i)
        self.assertLessEqual(len(auth_guard._OK), auth_guard.OK_MAX)

    def test_expired_entries_purged_first(self):
        """满了先清过期项，不要让一条活凭据被挤掉。"""
        with mock.patch.object(auth_guard, "OK_TTL", -1.0):
            auth_guard._ok_put("stale-1")
        with mock.patch.object(auth_guard, "OK_TTL", 600.0):
            for i in range(auth_guard.OK_MAX - 1):
                auth_guard._ok_put("live-%d" % i)
            auth_guard._ok_put("live-last")
        self.assertNotIn("stale-1", auth_guard._OK)


if __name__ == "__main__":
    unittest.main(verbosity=2)
