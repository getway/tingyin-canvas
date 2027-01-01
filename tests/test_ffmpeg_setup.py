# -*- coding: utf-8 -*-
"""ffmpeg 定位单一入口 + 自动安装（app/procutil.py、app/ffmpeg_setup.py）。

覆盖：
  1. 解析优先级：SIMPLE_FFMPEG > SIMPLE_FFMPEG_DIR > 数据根 tools/ffmpeg/bin；
  2. 数据根 bin 优先于系统安装位（不依赖 PATH）；
  3. 自动安装：假网络源 → 流式下载 → 只挑 ffmpeg/ffprobe 解压（忽略目录穿越）
     → 原子换入 → 状态 ready/source=auto 且写 install.json；
  4. 第一个源失败自动换下一个；全失败进 error 且冷却期内不重打，force 才重试；
  5. SIMPLE_FFMPEG_AUTOINSTALL=0 时绝不下载。

全部不打网络：用内存假 opener 替换 `_openers()`，`_verify` 打桩不真跑 -version，
`_MIN_SIZE` 调小；不建本地 socket（避开 Windows 临时端口耗尽时测试失败）。
"""
from __future__ import annotations

import io
import os
import shutil
import tempfile
import unittest
import urllib.error
import zipfile
from pathlib import Path
from unittest import mock

from app import config, ffmpeg_setup, procutil, sysenv

_ENV_KEYS = ("SIMPLE_FFMPEG", "SIMPLE_FFPROBE", "SIMPLE_FFMPEG_DIR",
             "SIMPLE_FFMPEG_URL", "SIMPLE_FFMPEG_AUTOINSTALL")
BASE = "http://ffmpeg.test"


def _tool(name: str) -> str:
    return name + ".exe" if sysenv.IS_WINDOWS else name


def _zip_bytes(files: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, data in files.items():
            zf.writestr(name, data)
    return buf.getvalue()


class _FakeResp:
    def __init__(self, body: bytes):
        self._buf = io.BytesIO(body)
        self.headers = {"Content-Length": str(len(body))}

    def read(self, size: int = -1) -> bytes:
        return self._buf.read(size)

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class _FakeOpener:
    """按 URL 返回预设字节；不在 routes 里就抛 404（模拟下载源不可用）。"""

    def __init__(self, case):
        self.case = case

    def open(self, req, timeout=None):
        url = req.full_url if hasattr(req, "full_url") else str(req)
        self.case.hits.append(url)
        body = self.case.routes.get(url)
        if body is None:
            raise urllib.error.HTTPError(url, 404, "nope", {}, io.BytesIO(b""))
        return _FakeResp(body)


class _EnvCase(unittest.TestCase):
    """临时数据根 + 清理 ffmpeg 相关环境变量（避免本机影响）。"""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="ffmpeg-setup-"))
        self._saved = {k: os.environ.pop(k, None) for k in _ENV_KEYS}
        self._data_patch = mock.patch.object(config, "DATA_DIR", self.tmp)
        self._data_patch.start()
        ffmpeg_setup.reset_for_tests()

    def tearDown(self):
        ffmpeg_setup.reset_for_tests()
        self._data_patch.stop()
        for key, value in self._saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        shutil.rmtree(self.tmp, ignore_errors=True)


class ResolverPriorityTests(_EnvCase):
    def _touch(self, path: Path) -> Path:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"x")
        return path

    def test_explicit_env_wins_over_dir(self):
        one = self._touch(self.tmp / "one" / _tool("ffmpeg"))
        two = self.tmp / "two"
        self._touch(two / _tool("ffmpeg"))
        probe = self._touch(two / _tool("ffprobe"))
        with mock.patch.dict(os.environ, {"SIMPLE_FFMPEG": str(one),
                                          "SIMPLE_FFMPEG_DIR": str(two)}):
            self.assertEqual(procutil.ffmpeg_exe(), str(one))
            self.assertEqual(procutil.ffprobe_exe(), str(probe))

    def test_data_root_tools_before_system_path(self):
        ff = self._touch(self.tmp / "tools" / "ffmpeg" / "bin" / _tool("ffmpeg"))
        probe = self._touch(self.tmp / "tools" / "ffmpeg" / "bin" / _tool("ffprobe"))
        self.assertEqual(procutil.ffmpeg_exe(), str(ff), "数据根自动安装目录应优先于系统 PATH")
        self.assertEqual(procutil.ffprobe_exe(), str(probe))
        st = ffmpeg_setup.state()
        self.assertTrue(st["ready"] and st["complete"])
        self.assertEqual(st["source"], "auto")

    def test_missing_everywhere_is_none(self):
        with mock.patch.object(procutil, "_find_tool", return_value=None):
            self.assertIsNone(procutil.ffmpeg_exe())
            self.assertIsNone(procutil.ffprobe_exe())
            self.assertFalse(procutil.ffmpeg_available())


class _InstallCase(_EnvCase):
    """把「本机有没有 ffmpeg」换成只看临时 bin 目录，模拟干净机器。"""

    def setUp(self):
        super().setUp()
        self.hits: list[str] = []
        self.routes: dict[str, bytes] = {}
        self._patches = [
            mock.patch.object(procutil, "ffmpeg_exe",
                              side_effect=lambda: self._fake_exe("ffmpeg")),
            mock.patch.object(procutil, "ffprobe_exe",
                              side_effect=lambda: self._fake_exe("ffprobe")),
            mock.patch.dict(ffmpeg_setup._MIN_SIZE, {"ffmpeg": 8, "ffprobe": 8}),
            mock.patch.object(ffmpeg_setup, "_verify",
                              side_effect=lambda path, name: f"{name} fake-1.0"),
            mock.patch.object(ffmpeg_setup, "_openers",
                              side_effect=lambda: (("fake", _FakeOpener(self), 5.0),)),
        ]
        for item in self._patches:
            item.start()

    def tearDown(self):
        for item in reversed(self._patches):
            item.stop()
        super().tearDown()

    def _fake_exe(self, name: str):
        path = ffmpeg_setup.bin_dir() / _tool(name)
        return str(path) if path.is_file() else None

    def _good_zip(self) -> bytes:
        return _zip_bytes({
            "ffmpeg-build/bin/ffmpeg.exe": b"MZ-fake-ffmpeg",
            "ffmpeg-build/bin/ffprobe.exe": b"MZ-fake-ffprobe",
            "ffmpeg-build/README.txt": os.urandom(110 * 1024),   # 过下载体积下限，随机不可压
        })

    def test_install_from_local_source(self):
        self.routes[BASE + "/ffmpeg.zip"] = self._good_zip()
        os.environ["SIMPLE_FFMPEG_URL"] = BASE + "/ffmpeg.zip"
        st = ffmpeg_setup.ensure_wait(timeout=20)
        self.assertTrue(st["ready"] and st["complete"], st)
        self.assertEqual(st["source"], "auto")
        self.assertEqual(st["phase"], "ready")
        self.assertTrue((ffmpeg_setup.bin_dir() / _tool("ffmpeg")).is_file())
        self.assertTrue((ffmpeg_setup.bin_dir() / _tool("ffprobe")).is_file())
        self.assertEqual((ffmpeg_setup.bin_dir() / _tool("ffmpeg")).read_bytes(), b"MZ-fake-ffmpeg")
        meta = ffmpeg_setup._meta()
        self.assertEqual(meta.get("url"), BASE + "/ffmpeg.zip")
        self.assertEqual(len(self.hits), 1)
        # 已就绪后再 ensure 不再下载
        ffmpeg_setup.ensure()
        self.assertEqual(len(self.hits), 1)

    def test_extract_only_tools_and_ignores_slip(self):
        archive = self.tmp / "pack.zip"
        archive.write_bytes(_zip_bytes({
            "../../evil.txt": b"evil",
            "pkg/bin/ffmpeg.exe": b"MZ-ffmpeg",
            "pkg/share/ffmpeg.txt": b"doc",
            "pkg/bin/ffprobe.exe": b"MZ-ffprobe",
        }))
        staging = self.tmp / "staging"
        found = ffmpeg_setup._extract(archive, staging)
        self.assertEqual(sorted(found), ["ffmpeg", "ffprobe"])
        self.assertEqual(found["ffmpeg"].read_bytes(), b"MZ-ffmpeg")
        self.assertFalse((self.tmp / "evil.txt").exists())
        self.assertFalse(any("ffmpeg.txt" in p.name for p in staging.iterdir()))

    def test_extract_tar_xz_tools(self):
        import tarfile
        archive = self.tmp / "pack.tar.xz"
        with tarfile.open(archive, "w:xz") as tf:
            for name, data in (("ffmpeg-latest/bin/ffmpeg", b"#!ffmpeg"),
                               ("ffmpeg-latest/bin/ffprobe", b"#!ffprobe"),
                               ("ffmpeg-latest/README", b"doc")):
                info = tarfile.TarInfo(name)
                info.size = len(data)
                tf.addfile(info, io.BytesIO(data))
        found = ffmpeg_setup._extract(archive, self.tmp / "stage-tar")
        self.assertEqual(sorted(found), ["ffmpeg", "ffprobe"])
        self.assertEqual(found["ffmpeg"].read_bytes(), b"#!ffmpeg")

    def test_first_source_fails_then_second_used(self):
        self.routes[BASE + "/good.zip"] = self._good_zip()
        os.environ["SIMPLE_FFMPEG_URL"] = BASE + "/bad.zip " + BASE + "/good.zip"
        st = ffmpeg_setup.ensure_wait(timeout=20)
        self.assertTrue(st["ready"], st)
        self.assertEqual(self.hits, [BASE + "/bad.zip", BASE + "/good.zip"])
        self.assertEqual(ffmpeg_setup._meta().get("url"), BASE + "/good.zip")

    def test_all_fail_error_then_cooldown_and_force(self):
        os.environ["SIMPLE_FFMPEG_URL"] = BASE + "/missing.zip"
        st = ffmpeg_setup.ensure_wait(timeout=20)
        self.assertFalse(st["ready"])
        self.assertEqual(st["phase"], "error")
        self.assertIn("missing.zip", st["error"])
        hits = len(self.hits)
        # 冷却期内再 ensure 不重打
        st2 = ffmpeg_setup.ensure()
        self.assertEqual(st2["phase"], "error")
        self.assertEqual(len(self.hits), hits)
        # force 立即重试
        ffmpeg_setup.ensure(force=True)
        ffmpeg_setup.ensure_wait(timeout=20)
        self.assertGreater(len(self.hits), hits)

    def test_auto_install_disabled(self):
        self.routes[BASE + "/ffmpeg.zip"] = self._good_zip()
        os.environ["SIMPLE_FFMPEG_URL"] = BASE + "/ffmpeg.zip"
        os.environ["SIMPLE_FFMPEG_AUTOINSTALL"] = "0"
        st = ffmpeg_setup.ensure()
        self.assertFalse(st["ready"])
        self.assertEqual(st["phase"], "disabled")
        self.assertIn("SIMPLE_FFMPEG_AUTOINSTALL", st["error"])
        self.assertEqual(self.hits, [])


if __name__ == "__main__":
    unittest.main()
