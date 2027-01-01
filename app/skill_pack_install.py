# -*- coding: utf-8 -*-
"""技能包安装与卸载落盘（从 skill_packs 拆出，保持 R11 体积上限）。"""
from __future__ import annotations

import io
import shutil
import time
import zipfile
from pathlib import Path
from typing import Any, Callable

from . import agent_pipelines, config, film_lab, import_guard, skill_standard

PROBLEM_LIMIT = 6


def retire(dest: Path, trash_dir: Path) -> str:
    """把一个包移进回收站（R2：只增不毁，删了还能捞回来）。"""
    trash_dir.mkdir(parents=True, exist_ok=True)
    target = trash_dir / ("%s.%s" % (dest.name, time.strftime("%Y%m%d-%H%M%S")))
    shutil.move(str(dest), str(target))
    return target.name


def write_pack(dest: Path, rows: list[tuple[str, bytes]], trash_dir: Path) -> None:
    if dest.exists():
        retire(dest, trash_dir)
    dest.mkdir(parents=True, exist_ok=True)
    for rel, data in rows:
        target = dest / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)


def _guard(rel: str, size: int, seen: int, total: int,
           max_file: int, max_files: int, max_total: int,
           err_cls: type[Exception]) -> None:
    if size > max_file:
        raise err_cls("单个文件超过上限（%d KB）：%s" % (max_file // 1024, rel[:60]))
    if seen >= max_files or total > max_total:
        raise err_cls("技能包超过上限（%d 个文件 / %d MB）"
                      % (max_files, max_total // 1024 // 1024))


def _format_problems(problems: list[str]) -> str:
    head = "这不是标准的 Agent Skills 包（%d 处不合规）：" % len(problems)
    shown = problems[:PROBLEM_LIMIT]
    tail = ("；另有 %d 处同类问题" % (len(problems) - len(shown))
            if len(problems) > len(shown) else "")
    return head + "；".join(shown) + tail


def install_rows(pack_id: str, rows: list[tuple[str, bytes]], replace: bool, *,
                 root_dir: Path, trash_dir: Path, summary_fn: Callable[[str], dict[str, Any]],
                 err_cls: type[Exception]) -> dict[str, Any]:
    problems = skill_standard.check_pack(rows)
    if problems:
        raise err_cls(_format_problems(problems), 422)
    pid = str(pack_id or "").strip()
    if not agent_pipelines.ID_RE.match(pid):
        raise err_cls("技能包 id 只能用小写字母、数字、点、下划线、连字符：%s" % pid[:40])
    dest = root_dir / pid
    if dest.exists() and not replace:
        raise err_cls("已经装过 %s（要覆盖请带 replace）" % pid, 409)
    write_pack(dest, rows, trash_dir)
    return summary_fn(pid)


def install_from_dir(source: str, pack_id: str, replace: bool, *,
                     allowed_ext: frozenset[str], max_file: int, max_files: int, max_total: int,
                     skipped_fn: Callable[[str], bool], root_dir: Path, trash_dir: Path,
                     summary_fn: Callable[[str], dict[str, Any]],
                     err_cls: type[Exception]) -> dict[str, Any]:
    if source == "builtin:tingyin-director":
        src = config.STATIC_DIR / "skills" / "tingyin-director"
        return install_from_dir(
            str(src), pack_id or "tingyin-director", replace,
            allowed_ext=allowed_ext, max_file=max_file, max_files=max_files,
            max_total=max_total, skipped_fn=skipped_fn, root_dir=root_dir,
            trash_dir=trash_dir, summary_fn=summary_fn, err_cls=err_cls)
    if source == "builtin:ty-shot-bridge":
        rel = "ty-shot-bridge/SKILL.md"
        return install_rows(
            pack_id or "ty-shot-bridge",
            [(rel, (config.STATIC_DIR / "skills" / rel).read_bytes())], replace,
            root_dir=root_dir, trash_dir=trash_dir, summary_fn=summary_fn, err_cls=err_cls)
    if source == film_lab.SOURCE:
        return install_rows(
            pack_id or film_lab.PACK, film_lab.pack_files(), replace,
            root_dir=root_dir, trash_dir=trash_dir, summary_fn=summary_fn, err_cls=err_cls)
    src = Path(str(source or "").strip()).expanduser()
    if not src.is_dir():
        raise err_cls("源目录不存在：%s" % str(src)[:120])
    rows: list[tuple[str, bytes]] = []
    total = 0
    for path in sorted(src.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(src).as_posix()
        if skipped_fn(rel) or path.suffix.lower() not in allowed_ext:
            continue
        size = path.stat().st_size
        total += size
        _guard(rel, size, len(rows), total, max_file, max_files, max_total, err_cls)
        rows.append((rel, path.read_bytes()))
    if not rows:
        raise err_cls("这个目录里没有可装的文本文件（.md / .txt / .json）")
    return install_rows(pack_id or src.name.lower(), rows, replace,
                        root_dir=root_dir, trash_dir=trash_dir,
                        summary_fn=summary_fn, err_cls=err_cls)


def install_from_zip(raw: bytes, pack_id: str, replace: bool, *,
                     allowed_ext: frozenset[str], max_file: int, max_files: int, max_total: int,
                     skipped_fn: Callable[[str], bool], root_dir: Path, trash_dir: Path,
                     summary_fn: Callable[[str], dict[str, Any]],
                     err_cls: type[Exception]) -> dict[str, Any]:
    if not raw:
        raise err_cls("zip 是空的")
    if len(raw) > max_total:
        raise err_cls("zip 超过 %d MB" % (max_total // 1024 // 1024), 413)
    rows: list[tuple[str, bytes]] = []
    total = 0
    with zipfile.ZipFile(io.BytesIO(raw)) as zf:
        infos = zf.infolist()
        if len(infos) > max_files * 4:
            raise err_cls("zip 条目过多（%d）" % len(infos))
        for info in infos:
            if info.is_dir():
                continue
            rel = import_guard._safe_member(info.filename)   # noqa: SLF001
            if rel is None:
                raise err_cls("zip 里有非法路径：%s" % str(info.filename)[:60])
            if skipped_fn(rel) or Path(rel).suffix.lower() not in allowed_ext:
                continue
            if (info.external_attr >> 16) & 0o170000 == 0o120000:
                raise err_cls("zip 里不允许符号链接：%s" % rel[:60])
            size = int(info.file_size or 0)
            total += size
            _guard(rel, size, len(rows), total, max_file, max_files, max_total, err_cls)
            rows.append((rel, zf.read(info)))
    if not rows:
        raise err_cls("zip 里没有可装的文本文件（.md / .txt / .json）")
    heads = {rel.split("/")[0] for rel, _data in rows}
    guess = heads.pop() if len(heads) == 1 and "/" in rows[0][0] else "pack"
    return install_rows(pack_id or guess.lower(), rows, replace,
                        root_dir=root_dir, trash_dir=trash_dir,
                        summary_fn=summary_fn, err_cls=err_cls)
