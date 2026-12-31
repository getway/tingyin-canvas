# -*- coding: utf-8 -*-
"""两份 `.env` 谁说了算（`app/config._load_dotenv`）。

交付给别人的机器上会有两份配置：项目目录一份、数据根一份。项目目录随镜像被整个
替换，用户改在那里等于白改；数据根在云存储上、跟着账号走。所以口径是**数据根优先，
项目里的当兜底**，真实环境变量永远最高。

这组用例防的是「顺序写反」——写反了不会报错，只会让用户改了配置没反应，而且改了
数据根那份之后一重启又变回去，现场极难看出是加载顺序的问题。

端到端一律用独立进程：`config` 是 import 时就定死的模块常量，同进程里 reload 会被
上一轮的 `os.environ` 污染，测出来的顺序是假的。
"""
from __future__ import annotations

import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent

# 这些键只要出现在真实环境里，任何 .env 都不许改它们。
_CLEAN = ("SIMPLE_HOME", "SIMPLE_CONFIG_HOME", "SIMPLE_HOST", "SIMPLE_PORT",
          "SIMPLE_ALLOW_REMOTE", "SIMPLE_OPEN_BROWSER", "SIMPLE_DB_PATH")


def _base_env(**extra: str) -> dict:
    env = {k: v for k, v in os.environ.items() if k not in _CLEAN}
    env.update(extra)
    return env


class _TmpHome(unittest.TestCase):
    """给自己一个临时数据根，绝不动仓库 `data/`。"""

    def setUp(self) -> None:
        self.home = pathlib.Path(tempfile.mkdtemp(prefix="dotenv-")).resolve()
        self.addCleanup(self._cleanup)

    def _cleanup(self) -> None:
        tmp = pathlib.Path(tempfile.gettempdir()).resolve()
        if self.home.is_dir() and str(self.home).startswith(str(tmp)):
            shutil.rmtree(self.home, ignore_errors=True)

    def write_home_env(self, text: str) -> pathlib.Path:
        p = self.home / ".env"
        p.write_text(text, encoding="utf-8")
        return p

    def probe(self, expr: str, **env_extra: str) -> subprocess.CompletedProcess:
        """在独立进程里 import config 并求值，返回 CompletedProcess。"""
        env = _base_env(SIMPLE_HOME=str(self.home), **env_extra)
        return subprocess.run(
            [sys.executable, "-c", f"from app import config; {expr}"],
            cwd=str(ROOT), env=env, capture_output=True, text=True, timeout=120)


class HomeOverridesProjectTests(_TmpHome):
    """数据根那份盖得住项目根 / 默认值。"""

    def test_home_env_wins(self) -> None:
        """数据根写了端口，就该用这个端口，不管项目根那份写的是什么。"""
        self.write_home_env("SIMPLE_PORT=3111\nSIMPLE_HOST=0.0.0.0\n")
        r = self.probe("print(config.PORT); print(config.HOST)")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.split(), ["3111", "0.0.0.0"])

    def test_real_env_beats_home_env(self) -> None:
        """命令行 / 系统真给的变量最硬：数据根那份不许推翻它。"""
        self.write_home_env("SIMPLE_PORT=3111\n")
        r = self.probe("print(config.PORT)", SIMPLE_PORT="3222")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.strip(), "3222")

    def test_home_env_cannot_move_data_root(self) -> None:
        """数据根那份写 SIMPLE_HOME 不生效 —— 否则 os.environ 与 HOME_ROOT 各说各的。"""
        self.write_home_env("SIMPLE_HOME=/tmp/not-here-please\n")
        r = self.probe("print(config.HOME_ROOT)")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(pathlib.Path(r.stdout.strip()).resolve(), self.home)

    def test_no_home_env_is_fine(self) -> None:
        """数据根没放 .env 时行为不变：兜底到默认值，不报错。"""
        r = self.probe("print(config.PORT)")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.strip(), "3200")


class LoadDotenvUnitTests(_TmpHome):
    """`_load_dotenv` 本身的三种语义（override / protect / 真环境变量）。"""

    def setUp(self) -> None:
        super().setUp()
        from app import config
        self.config = config
        self._saved = {k: os.environ.get(k) for k in ("SIMPLE_DOTENV_PROBE_A",
                                                      "SIMPLE_DOTENV_PROBE_B")}
        self.addCleanup(self._restore)

    def _restore(self) -> None:
        for k, v in self._saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def test_override_false_keeps_existing(self) -> None:
        p = self.home / "a.env"
        p.write_text("SIMPLE_DOTENV_PROBE_A=from-file\n", encoding="utf-8")
        os.environ["SIMPLE_DOTENV_PROBE_A"] = "already"
        self.config._load_dotenv(p)
        self.assertEqual(os.environ["SIMPLE_DOTENV_PROBE_A"], "already")

    def test_override_true_replaces(self) -> None:
        p = self.home / "a.env"
        p.write_text("SIMPLE_DOTENV_PROBE_A=from-file\n", encoding="utf-8")
        os.environ["SIMPLE_DOTENV_PROBE_A"] = "from-project"
        real = self.config._REAL_ENV_KEYS
        self.config._REAL_ENV_KEYS = frozenset()      # 假装这个键不是真环境变量
        self.addCleanup(setattr, self.config, "_REAL_ENV_KEYS", real)
        self.config._load_dotenv(p, override=True)
        self.assertEqual(os.environ["SIMPLE_DOTENV_PROBE_A"], "from-file")

    def test_real_env_key_frozen(self) -> None:
        p = self.home / "a.env"
        p.write_text("SIMPLE_DOTENV_PROBE_B=from-file\n", encoding="utf-8")
        os.environ["SIMPLE_DOTENV_PROBE_B"] = "real"
        # `_REAL_ENV_KEYS` 是 import 时的快照；真实场景里这个键启动时就在里面，
        # 这里手工补进快照，否则测的就不是「真环境变量被冻结」这条语义。
        real = self.config._REAL_ENV_KEYS
        self.config._REAL_ENV_KEYS = frozenset(real | {"SIMPLE_DOTENV_PROBE_B"})
        self.addCleanup(setattr, self.config, "_REAL_ENV_KEYS", real)
        self.config._load_dotenv(p, override=True)
        self.assertEqual(os.environ["SIMPLE_DOTENV_PROBE_B"], "real")

    def test_protect_blocks_override(self) -> None:
        p = self.home / "a.env"
        p.write_text("SIMPLE_DOTENV_PROBE_A=from-file\n", encoding="utf-8")
        os.environ["SIMPLE_DOTENV_PROBE_A"] = "from-project"
        real = self.config._REAL_ENV_KEYS
        self.config._REAL_ENV_KEYS = frozenset()
        self.addCleanup(setattr, self.config, "_REAL_ENV_KEYS", real)
        self.config._load_dotenv(p, override=True,
                                 protect=("SIMPLE_DOTENV_PROBE_A",))
        self.assertEqual(os.environ["SIMPLE_DOTENV_PROBE_A"], "from-project")


if __name__ == "__main__":
    unittest.main()
