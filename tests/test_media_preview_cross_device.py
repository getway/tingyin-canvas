# -*- coding: utf-8 -*-
"""视频预览抽帧跨文件系统回归（2026-12-23 第三卷 235 个 mp4 全 415）。

临时帧落在系统 tmp、预览缓存落在 SIMPLE_HOME，两者不在同一文件系统时
os.replace 抛 EXDEV；_video_frame 必须退回 shutil.move，而不是吞成 None。
"""
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from app import config, media


class VideoFrameCrossDeviceTests(unittest.TestCase):
    def test_cross_device_falls_back_to_move(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            source = root / "clip.mp4"
            source.write_bytes(b"fake")
            frame = root / "frame.jpg"
            frame.write_bytes(b"\xff\xd8fake-jpeg")

            def cross_device(src, dst):
                raise OSError(18, "Invalid cross-device link")

            with mock.patch.object(config, "PREVIEW_DIR", root / "previews"), \
                    mock.patch.object(media, "_video_poster", lambda src, w: frame), \
                    mock.patch.object(media.os, "replace", cross_device):
                result = media._video_frame(source, 96)

            self.assertIsNotNone(result)
            self.assertTrue(result.is_file())
            self.assertEqual(result.read_bytes(), b"\xff\xd8fake-jpeg")
            self.assertFalse(frame.exists())  # move 已把临时帧搬走，不留垃圾


if __name__ == "__main__":
    unittest.main()
