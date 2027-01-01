"""构建独立目录试用包。引擎由设置页按需安装，构建时不读用户的模型与运行数据。"""
import argparse
import tempfile
from pathlib import Path

import build_backend as backend


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    out = args.out.resolve()
    if out.exists() or out.is_relative_to(backend.ROOT):
        parser.error("请指定仓库外的新目录")
    with tempfile.TemporaryDirectory(prefix="portable-build-") as temp:
        backend.BUILD_DIR = Path(temp)
        backend.DIST_DIR = Path(temp) / "dist"
        backend.WORK_DIR = Path(temp) / "work"
        backend.ENTRY = Path(__file__).with_name("portable_entry.py").resolve()
        backend.EXE_NAME = "tingyin-canvas"
        backend.RESOURCES = out
        backend.edition_drop("open")
        backend.build()


if __name__ == "__main__":
    main()
