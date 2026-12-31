# -*- coding: utf-8 -*-
"""扩展目录发现、启停状态落盘与入口模块加载辅助。"""
from __future__ import annotations

import importlib
import json
import os
import sys
from pathlib import Path
from typing import Any

from .. import config, sysenv

STATE_FILE = "extensions.json"


def state_path() -> Path:
    return Path(config.DATA_DIR) / STATE_FILE


def read_state() -> dict[str, Any]:
    try:
        raw = json.loads(state_path().read_text(encoding="utf-8"))
        return raw if isinstance(raw, dict) else {}
    except (OSError, ValueError, UnicodeDecodeError):
        return {}


def write_state(data: dict[str, Any]) -> None:
    target = state_path()
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, target)


def is_enabled(state: dict[str, Any], ext_id: str) -> bool:
    entry = (state.get("extensions") or {}).get(ext_id)
    return not (isinstance(entry, dict) and entry.get("enabled") is False)


def sub_enabled(ext_id: str, sub: str) -> bool:
    entry = (read_state().get("extensions") or {}).get(ext_id)
    if not isinstance(entry, dict):
        return True
    subs = entry.get("sub_features")
    return not (isinstance(subs, dict) and subs.get(sub) is False)


def sub_states(ext_id: str, manifest: dict[str, Any]) -> dict[str, bool]:
    return {s: sub_enabled(ext_id, s) for s in (manifest.get("sub_features") or [])}


def expand_candidate(path: Path) -> list[Path]:
    if not path.is_dir():
        return []
    if (path / "manifest.json").is_file():
        return [path]
    return sorted(
        child for child in path.iterdir()
        if child.is_dir() and (child / "manifest.json").is_file()
    )


def discover_dirs() -> list[Path]:
    """按优先级发现所有带 `manifest.json` 的本地扩展目录。

    支持两种开发同级组织形态：
      - 多扩展总仓：`../tingyin-ext/<ext_id>/manifest.json`
      - 单扩展仓库：`../ext-<id>/manifest.json`
    """
    if config.env("EXT_DISABLE") in ("1", "true", "yes"):
        return []
    roots: list[Path] = []
    raw_env = config.env("EXT_DIRS")
    if raw_env:
        for item in sysenv.split_paths(raw_env):
            roots.extend(expand_candidate(Path(item)))
    roots.extend(expand_candidate(Path(config.HOME_ROOT) / "extensions"))
    roots.extend(expand_candidate(Path(config.ROOT) / "bundled-extensions"))
    frozen = getattr(sys, "frozen", False)
    auto = config.env("EXT_AUTODISCOVER", "1").lower() not in ("0", "false", "no")
    if not raw_env and auto and not frozen:
        parent = Path(config.ROOT).parent
        if parent.is_dir():
            roots.extend(expand_candidate(parent / "tingyin-ext"))
            for child in sorted(parent.glob("ext-*")):
                roots.extend(expand_candidate(child))
    seen: set[Path] = set()
    unique: list[Path] = []
    for path in roots:
        resolved = path.resolve()
        if resolved not in seen:
            seen.add(resolved)
            unique.append(resolved)
    return unique


def prepend_sys_path(ext_dir: Path) -> None:
    for candidate in (ext_dir / "vendor", ext_dir):
        if candidate.is_dir():
            text = str(candidate.resolve())
            if text not in sys.path:
                sys.path.insert(0, text)


def resolve_entry(entry: str):
    mod_name, func_name = entry.split(":", 1)
    mod = importlib.import_module(mod_name)
    fn = getattr(mod, func_name, None)
    if not callable(fn):
        raise ValueError(f"入口函数不可调用：{entry}")
    return fn
