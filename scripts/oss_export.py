# -*- coding: utf-8 -*-
"""开源树导出与出口门禁：内部版进私有库，开源版进公共库。

    python scripts/oss_export.py --check            # 验一棵开源树（默认 HEAD）
    python scripts/oss_export.py --check --worktree # 提交前自验当前工作区
    python scripts/oss_export.py --out <目录>        # 导出，供提交到公共库
    python scripts/oss_export.py --print-drop       # 只打印剔除清单（pre-push 用）
    python scripts/oss_export.py --check --ref dev  # 验某个提交

## 为什么必须有这一步

两个仓库装的是**同一份代码的两种形态**：

| 仓库 | remote | 装什么 |
| --- | --- | --- |
| 私有库 | `private` | 内部版全集（含豆包这一整套） |
| 公共库 | `origin` | 只收本脚本产出的开源树 |

`dev` 跟踪 `private/dev`，裸 `git push` 就落在私有库，这是默认路径。往 `origin`
推**不能**直接推 `dev` —— 那样内部代码会连同历史一起公开。剔除清单的唯一来源是
`app/edition.py`（`open_drop_paths` / `open_edits`，打包脚本读的是同一份），这里
不另写路径，否则两处必然漂。

## 取树为什么用 `git archive` 而不是工作区

并行会话常驻，工作区常年是脏的（165 个未提交改动是常态）。导出必须锚在一个
**提交**上：`--ref` 默认 `HEAD`，产物只由该提交决定，跟此刻谁在改什么无关。

## 门禁判什么

1. 清单里的路径都不在了；
2. 剩下的 `.py` 里没有裸露的内部导入 —— **允许的形态只有一种**：包在
   `try: ... except ImportError` 里（`main.py` / `tasks.py` 就是靠它降级的）。
   这条用 AST 判，不 grep 源码：`edition.py` 的 docstring 里就写着 `app.doubao`，
   按文本搜会把自己判红；
3. 真起一次服务：豆包判不可用、`/doubao` 200 且前端页保留（带版本门横幅容器）、
   `/api/doubao/status` 404。前两条能靠读文件糊过去，第三条不能。
"""
from __future__ import annotations

import argparse
import ast
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import edition  # noqa: E402  - 需要先有 sys.path

# 内部版的模块前缀。剩下的 .py 里出现这些导入且没被 try/except ImportError 兜住，
# 就是「开源树里还留着一条指向不存在模块的直路」，起服务时必炸。
INTERNAL_PREFIXES = ("doubao", "webchat", "agent_providers.deepseek_web")


def _git(*args: str) -> str:
    out = subprocess.run(["git", *args], cwd=str(ROOT), capture_output=True, text=True)
    if out.returncode != 0:
        raise SystemExit(f"git {' '.join(args)} 失败：{out.stderr.strip()[:300]}")
    return out.stdout


def fetch(ref: str, dest: Path) -> None:
    """按提交导出工作树（不碰工作区、不看未提交改动）。

    解包用标准库 `tarfile` 而不是系统 `tar`：Windows 上 `-C C:\\...` 里的冒号会被
    GNU tar 当成「远程主机」，报一个跟真实原因无关的 exit 1。
    """
    if dest.exists():
        shutil.rmtree(dest)
    dest.mkdir(parents=True)
    tar = dest.parent / f"{dest.name}.tar"
    try:
        subprocess.run(["git", "archive", "--format=tar", "-o", str(tar), ref],
                       cwd=str(ROOT), check=True, capture_output=True)
        with tarfile.open(tar) as fh:
            fh.extractall(dest, filter="data")      # 3.12+；旧版本忽略该参数
    except (subprocess.CalledProcessError, OSError, tarfile.TarError) as exc:
        raise SystemExit(f"取树失败（{ref}）：{exc}") from exc
    finally:
        tar.unlink(missing_ok=True)


def fetch_worktree(dest: Path) -> None:
    """按**工作区**导出（含未提交改动），给提交前自验用。

    取 `git ls-files`（已跟踪）+ `--others --exclude-standard`（新文件但不被
    忽略）两份，不扫目录：只扫工作区会把 `data/`、`logs/`、`.venv/` 带进来，
    导出的树跟要提交的东西对不上；只取已跟踪的又会漏掉刚写的新文件 ——
    那样冒烟会以「模块不存在」失败，而真正的原因是导出器少拷了文件。
    """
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
            continue                    # 工作区里已删的文件，本来就不该出现在树上
        dst = dest / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)


def prune(tree: Path) -> list[str]:
    """按清单删路径。清单里每项都必须真的存在 —— 不同步就报错，不静默跳过。"""
    gone: list[str] = []
    for rel in edition.open_drop_paths():
        target = tree / rel.rstrip("/")
        if not target.exists():
            raise SystemExit(f"剔除清单与仓库不同步：{rel} 在 {tree.name} 里不存在")
        if target.is_dir():
            shutil.rmtree(target)
        else:
            target.unlink()
        gone.append(rel)
    for rel, old, new in edition.open_edits():
        page = tree / rel
        if not page.is_file():
            raise SystemExit(f"要改的文件不存在：{rel}")
        text = page.read_text(encoding="utf-8")
        if old not in text:
            raise SystemExit(f"{rel} 里找不到这行原文（清单过期了）：{old[:60]}")
        page.write_text(text.replace(old, new, 1), encoding="utf-8")
    return gone


def _imported(node: ast.AST) -> list[str]:
    """一个 Import / ImportFrom 指向哪些模块（相对导入拼成包内全名）。"""
    if isinstance(node, ast.Import):
        return [a.name for a in node.names]
    if isinstance(node, ast.ImportFrom):
        base = node.module or ""
        return [base] + [f"{base}.{a.name}" if base else a.name for a in node.names]
    return []


def _skip_names(body: ast.AST) -> set[str]:
    """可以当「跳过」用的装饰器名，含模块级别名。

    用例里通常写成 `NEEDS_DOUBAO = unittest.skipUnless(...)` 再 `@NEEDS_DOUBAO`，
    只认字面量 `skipUnless` 会漏掉全部别名 —— 那正是本项目现在的写法。
    """
    names = {"skipUnless", "skipIf"}
    for node in getattr(body, "body", []):
        if not isinstance(node, ast.Assign):
            continue
        value = node.value.func if isinstance(node.value, ast.Call) else node.value
        label = value.attr if isinstance(value, ast.Attribute) else getattr(value, "id", "")
        if label in ("skipUnless", "skipIf"):
            names.update(t.id for t in node.targets if isinstance(t, ast.Name))
    return names


def _skip_marked(fn: ast.AST, names: set[str]) -> bool:
    """函数/类是否带 skip 装饰器。"""
    for dec in getattr(fn, "decorator_list", []):
        target = dec.func if isinstance(dec, ast.Call) else dec
        label = target.attr if isinstance(target, ast.Attribute) else getattr(target, "id", "")
        if label in names:
            return True
    return False


def _guarded_ids(body: ast.AST) -> set[int]:
    """在开源树里**不会执行**的导入节点。

    两种形态：
      1. `try: import x` + `except ImportError` —— 模块缺失时走降级分支；
      2. 用例上的 `@skipUnless(能力可用)` —— 开源树里这条用例根本不跑。

    别的写法都不算：`if found: import x` 在模块整个不存在时照样炸。
    """
    keep: set[int] = set()
    names = _skip_names(body)
    for node in ast.walk(body):
        if isinstance(node, ast.Try):
            catches = any(
                (isinstance(h.type, ast.Name) and h.type.id in ("ImportError", "Exception"))
                or (isinstance(h.type, ast.Tuple)
                    and any(isinstance(e, ast.Name) and e.id in ("ImportError", "Exception")
                            for e in h.type.elts))
                for h in node.handlers if h.type is not None
            )
            if catches:
                keep.update(id(s) for s in ast.walk(node)
                            if isinstance(s, (ast.Import, ast.ImportFrom)))
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            if _skip_marked(node, names):
                keep.update(id(s) for s in ast.walk(node)
                            if isinstance(s, (ast.Import, ast.ImportFrom)))
    return keep


# 只扫发布集里的代码目录（AGENTS §4.1）：`data/`、`logs/`、`.venv/` 是运行数据
# 与本机环境，里面的临时脚本不随仓库走，扫它们只会把噪音当问题报。
SCAN_DIRS = ("app", "scripts", "tests", "examples")


def _py_files(tree: Path) -> list[Path]:
    files: list[Path] = sorted(tree.glob("*.py"))
    for name in SCAN_DIRS:
        base = tree / name
        if base.is_dir():
            files.extend(sorted(base.rglob("*.py")))
    return files


def _dropped(rel: str, drops: list[str]) -> bool:
    """这个文件在开源树里会不会已经不存在了（清单里的目录/文件）。"""
    return any(rel == d or rel.startswith(d) for d in drops)


def bare_imports(tree: Path) -> list[tuple[str, int, str]]:
    """没被兜住的内部导入：[(文件, 行号, 模块)]。

    已经要被删掉的文件不查（`deepseek_web.py` 自己也 import 别的内部模块，
    那是内部版内部的事）；查的是**留下来**的文件里有没有一条直路指向不存在的模块。
    """
    drops = edition.open_drop_paths()
    bad: list[tuple[str, int, str]] = []
    for path in _py_files(tree):
        rel = path.relative_to(tree).as_posix()
        if _dropped(rel, drops):
            continue
        try:
            body = ast.parse(path.read_text(encoding="utf-8"))
        except (SyntaxError, UnicodeDecodeError) as exc:
            raise SystemExit(f"{rel} 解析失败：{exc}") from exc
        guarded = _guarded_ids(body)
        for node in ast.walk(body):
            if not isinstance(node, (ast.Import, ast.ImportFrom)) or id(node) in guarded:
                continue
            for mod in _imported(node):
                if any(mod == p or mod.endswith("." + p) or mod.startswith(p + ".")
                       for p in INTERNAL_PREFIXES):
                    bad.append((rel, getattr(node, "lineno", 0), mod))
    return bad


SMOKE = """
import sys
from app import edition
assert not edition.available('doubao'), '开源树里豆包被判成可用（模块没删干净？）'
from app import main
from fastapi.testclient import TestClient
with TestClient(main.app, base_url='http://127.0.0.1:3999') as c:
    page = c.get('/doubao')
    assert page.status_code == 200, f'/doubao 应为前端页，实际 {page.status_code}'
    assert 'dbGate' in page.text, '/doubao 前端页没留版本门横幅容器'
    assert c.get('/api/doubao/status').status_code == 404, '豆包后端接口居然还在'
    assert c.get('/api/status').status_code == 200, '服务起不来'
    wizard = c.get('/setup')
    assert wizard.status_code == 200, f'/setup 首次设置页不在，实际 {wizard.status_code}'
    assert 'suSteps' in wizard.text, '/setup 不是首次设置向导（页面骨架没渲染出来）'
    info = c.get('/api/setup')
    assert info.status_code == 200, f'/api/setup 不在，实际 {info.status_code}'
    assert info.json().get('done') is False, '新装环境不该是「已设置过」'
print('smoke ok')
"""


def smoke(tree: Path) -> str:
    """真起一次服务，验「没有豆包也照常跑」。"""
    home = Path(tempfile.mkdtemp(prefix="oss-smoke-"))
    env = {k: v for k, v in os.environ.items() if k != "PYTHONPATH"}
    env["SIMPLE_HOME"] = str(home)
    env["SIMPLE_DATA_DIR"] = str(home / "data")
    try:
        out = subprocess.run([sys.executable, "-c", SMOKE], cwd=str(tree), env=env,
                             capture_output=True, text=True, timeout=180)
    finally:
        shutil.rmtree(home, ignore_errors=True)
    if out.returncode != 0:
        detail = (out.stderr or out.stdout).strip().splitlines()
        raise SystemExit("冒烟失败：\n  " + "\n  ".join(detail[-8:]))
    return (out.stdout or "").strip().splitlines()[-1]


def check(tree: Path) -> list[str]:
    gone = prune(tree)
    left = [p for p in edition.open_drop_paths() if (tree / p.rstrip("/")).exists()]
    if left:
        raise SystemExit(f"剔除没生效：{left}")
    bad = bare_imports(tree)
    if bad:
        raise SystemExit("开源树里还有裸的内部导入（要么删掉，要么包进 try/except ImportError）：\n"
                         + "\n".join(f"  {f}:{ln}  {m}" for f, ln, m in bad[:20]))
    # 豆包前展开源版一起发（2026-12-13 用户拍板）：它必须留在树上，
    # 页面顶部按 /api/edition 显示「仅内部版」横幅；后端仍整块剔除。
    stat = (tree / "static" / "doubao.html").exists()
    if not stat:
        raise SystemExit("static/doubao.html 不在（前端应随开源版发布）")
    print(f"[oss] 剔除 {len(gone)} 项，裸导入 0，冒烟 {smoke(tree)}")
    return gone


def main() -> int:
    ap = argparse.ArgumentParser(description="开源树导出与出口门禁")
    ap.add_argument("--ref", default="HEAD", help="按哪个提交取树（默认 HEAD）")
    ap.add_argument("--worktree", action="store_true",
                    help="按工作区取树（含未提交改动），提交前自验用")
    ap.add_argument("--out", help="导出到这个目录（不给就导到系统临时目录并清理）")
    ap.add_argument("--check", action="store_true", help="只验，不保留产物")
    ap.add_argument("--print-drop", action="store_true", help="打印剔除清单后退出")
    args = ap.parse_args()

    if args.print_drop:
        print("\n".join(edition.open_drop_paths()))
        return 0

    def materialize(dest: Path) -> None:
        if args.worktree:
            fetch_worktree(dest)
        else:
            fetch(args.ref, dest)

    out = Path(args.out).resolve() if args.out else None
    if out:
        materialize(out)
        gone = check(out)
        print(f"[oss] 已导出 {len(gone)} 项剔除后的开源树：{out}")
        print("[oss] 推 origin 前先确认公共库现有历史是否已含内部代码（AGENTS §4.5）")
        return 0

    tmp = Path(tempfile.mkdtemp(prefix="oss-tree-")) / "tree"
    try:
        materialize(tmp)
        check(tmp)
        print("[oss] 通过：这棵树可以推 origin")
        return 0
    finally:
        shutil.rmtree(tmp.parent, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
