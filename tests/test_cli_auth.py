# -*- coding: utf-8 -*-
"""命令行改账号密码（`app/cli_auth.py`）。

这组用例只防两件事，都是「用这条命令救命时」才会暴露的：

1. **改错了地方**：数据根不在默认位置（`SIMPLE_HOME` / `.env` / 指针）时，
   命令必须写到服务真正在用的那一份 `auth.json`；`--home` 要在导入 `config`
   *之前*生效，否则改的是仓库里那份、服务读的还是另一份。
2. **清空之后没人知道**：`clear` 等于把登录整个拆掉，输出里必须明说「现在谁都能进」。

一律用 `subprocess` 跑真命令：`--home` 的生效顺序只有在独立进程里才测得到。
"""
from __future__ import annotations

import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent


class CliAuthTests(unittest.TestCase):
    def setUp(self) -> None:
        self.home = tempfile.mkdtemp(prefix="cli-auth-")
        self.addCleanup(self._cleanup)

    def _cleanup(self) -> None:
        # 只删自己 mkdtemp 出来的那个目录，且校验它确实在系统临时目录下。
        path = pathlib.Path(self.home).resolve()
        if path.is_dir() and str(path).startswith(str(pathlib.Path(tempfile.gettempdir()).resolve())):
            shutil.rmtree(path, ignore_errors=True)

    def _run(self, *args: str, stdin: str = "") -> subprocess.CompletedProcess:
        env = {k: v for k, v in os.environ.items()
               if k not in ("SIMPLE_HOME", "SIMPLE_CONFIG_HOME", "SIMPLE_AUTH_DISABLED")}
        env["PYTHONIOENCODING"] = "utf-8"
        return subprocess.run(
            [sys.executable, "-m", "app.cli_auth", "--home", self.home, *args],
            cwd=str(ROOT), env=env, input=stdin, capture_output=True,
            text=True, encoding="utf-8", errors="replace", timeout=120,
        )

    @property
    def auth_file(self) -> pathlib.Path:
        return pathlib.Path(self.home) / "data" / "auth.json"

    def test_status_says_nothing_set_yet(self) -> None:
        proc = self._run("status")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("未设密码", proc.stdout)
        self.assertFalse(self.auth_file.exists(), "只看状态不能落盘")

    def test_passwd_writes_into_home_and_enables_auth(self) -> None:
        proc = self._run("passwd", "--user", "demo", "--password-stdin",
                         stdin="demo-pass-123\n")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("已更新账号：demo", proc.stdout)
        data = json.loads(self.auth_file.read_text(encoding="utf-8"))
        self.assertTrue(data["enabled"])
        self.assertEqual(data["username"], "demo")
        self.assertTrue(data["hash"] and data["salt"])
        self.assertNotIn("demo-pass-123", self.auth_file.read_text(encoding="utf-8"),
                         "明文密码不能落盘")

    def test_short_password_is_rejected_and_nothing_written(self) -> None:
        proc = self._run("passwd", "--password-stdin", stdin="ab\n")
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("密码至少", proc.stderr)
        self.assertFalse(self.auth_file.exists())

    def test_off_keeps_credentials(self) -> None:
        self._run("passwd", "--user", "demo", "--password-stdin", stdin="demo-pass-123\n")
        proc = self._run("off")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        data = json.loads(self.auth_file.read_text(encoding="utf-8"))
        self.assertFalse(data["enabled"])
        self.assertTrue(data["hash"], "关开关不该抹掉密码")

    def test_clear_removes_file_and_warns(self) -> None:
        self._run("passwd", "--password-stdin", stdin="demo-pass-123\n")
        self.assertTrue(self.auth_file.exists())
        proc = self._run("clear")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertFalse(self.auth_file.exists())
        self.assertIn("谁拿到地址都能进", proc.stdout)


if __name__ == "__main__":
    unittest.main(verbosity=2)
