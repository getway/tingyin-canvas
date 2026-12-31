# -*- coding: utf-8 -*-
"""主干开源洁净门禁：单主干时代不再维护剔除清单，直接验证主干无私有扩展残留。

    python scripts/oss_export.py --check            # 验当前 HEAD
    python scripts/oss_export.py --check --worktree # 提交前验工作区
    python scripts/oss_export.py --out <目录>        # 导出干净源码树

门禁判三件事：
  1. 主干源码（app/、static/）中不存在已迁出扩展的硬编码导入或接口路径；
  2. 禁用扩展（SIMPLE_EXT_DISABLE=1）起真实服务：pack.kind == "open"、/api/status 200、
     /api/extensions 200、/setup 200；
  3. 关键开源能力（如视频生成预览）完整保留。
"""
from __future__ import annotations

import argparse
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

FORBIDDEN_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("app.doubao import", re.compile(r"\b(?:from|import)\s+(?:app\.)?doubao\b")),
    ("app.webchat import", re.compile(r"\b(?:from|import)\s+(?:app\.)?webchat\b")),
    ("doubao API path", re.compile(r"/api/doubao/")),
    ("nomark topbar button", re.compile(r"\bbtnNomarkStock\b")),
)

SCAN_GLOBS = ("app/**/*.py", "static/*.html", "static/js/*.js")

SMOKE = """
import os
os.environ['SIMPLE_EXT_DISABLE'] = '1'
from app import edition, main
from fastapi.testclient import TestClient

assert edition.mark()['kind'] == 'open', f"主干无扩展时应为 open，实际 {edition.mark()}"
with TestClient(main.app, base_url='http://127.0.0.1:3999') as c:
    assert c.get('/api/status').status_code == 200, '服务起不来'
    exts = c.get('/api/extensions')
    assert exts.status_code == 200 and exts.json().get('extensions') == [], exts.text
    assert c.get('/api/doubao/status').status_code == 404, '无扩展时不该有豆包接口'
    assert c.get('/setup').status_code == 200, '/setup 不可达'
    h3 = c.get('/h3')
    assert h3.status_code == 200 and 'canvas-gen-preview.js' in h3.text, '视频预览丢失'
print('smoke ok')
"""


def _git(*args: str) -> str:
    out = subprocess.run(["git", *args], cwd=str(ROOT), capture_output=True, text=True)
    if out.returncode != 0:
        raise SystemExit(f"git {' '.join(args)} 失败：{out.stderr.strip()[:300]}")
    return out.stdout


def fetch(ref: str, dest: Path) -> None:
    if dest.exists():
        shutil.rmtree(dest)
    dest.mkdir(parents=True)
    tar = dest.parent / f"{dest.name}.tar"
    try:
        subprocess.run(["git", "archive", "--format=tar", "-o", str(tar), ref],
                       cwd=str(ROOT), check=True, capture_output=True)
        with tarfile.open(tar) as fh:
            fh.extractall(dest, filter="data")
    finally:
        tar.unlink(missing_ok=True)


def fetch_worktree(dest: Path) -> None:
    if dest.exists():
        shutil.rmtree(dest)
    dest.mkdir(parents=True)
    listed = _git("ls-files", "-z").split("\0")
    listed += _git("ls-files", "--others", "--exclude-standard", "-z").split("\0")
    for rel in listed:
        if not rel:
            continue
        src = ROOT / rel
        if not src.is_file():
            continue
        dst = dest / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)


def scan_leaks(tree: Path) -> list[tuple[str, int, str]]:
    hits: list[tuple[str, int, str]] = []
    for pattern in SCAN_GLOBS:
        for path in sorted(tree.glob(pattern)):
            if not path.is_file():
                continue
            rel = path.relative_to(tree).as_posix()
            for lineno, line in enumerate(path.read_text(encoding="utf-8", errors="ignore").splitlines(), 1):
                for label, rx in FORBIDDEN_PATTERNS:
                    if rx.search(line):
                        hits.append((rel, lineno, label))
    return hits


def smoke(tree: Path) -> str:
    home = Path(tempfile.mkdtemp(prefix="oss-smoke-"))
    env = {k: v for k, v in os.environ.items() if k != "PYTHONPATH"}
    env["SIMPLE_HOME"] = str(home)
    env["SIMPLE_DATA_DIR"] = str(home / "data")
    env["SIMPLE_EXT_DISABLE"] = "1"
    try:
        out = subprocess.run([sys.executable, "-c", SMOKE], cwd=str(tree), env=env,
                             capture_output=True, text=True, timeout=180)
    finally:
        shutil.rmtree(home, ignore_errors=True)
    if out.returncode != 0:
        detail = (out.stderr or out.stdout).strip().splitlines()
        raise SystemExit("冒烟失败：\n  " + "\n  ".join(detail[-8:]))
    return (out.stdout or "").strip().splitlines()[-1]


def check(tree: Path) -> None:
    leaks = scan_leaks(tree)
    if leaks:
        raise SystemExit(
            "主干检测到私有扩展残留：\n"
            + "\n".join(f"  {f}:{ln}  {label}" for f, ln, label in leaks[:20])
        )
    print(f"[oss] {smoke(tree)}")


def main() -> int:
    parser = argparse.ArgumentParser(description="单主干开源洁净验证与导出")
    parser.add_argument("--check", action="store_true", help="运行开源洁净检查与冒烟")
    parser.add_argument("--worktree", action="store_true", help="基于当前工作区而非 git 提交")
    parser.add_argument("--ref", default="HEAD", help="要检查/导出的 git 提交")
    parser.add_argument("--out", default="", help="导出目录")
    parser.add_argument("--print-drop", action="store_true", help="兼容旧 hook：现已无剔除路径")
    args = parser.parse_args()

    if args.print_drop:
        return 0
    if args.out:
        dest = Path(args.out).resolve()
        fetch_worktree(dest) if args.worktree else fetch(args.ref, dest)
        if args.check:
            check(dest)
        print(f"[oss] 已导出干净源码树到 {dest}")
        return 0

    tmp = Path(tempfile.mkdtemp(prefix="oss-check-"))
    try:
        tree = tmp / "tree"
        fetch_worktree(tree) if args.worktree else fetch(args.ref, tree)
        check(tree)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
