# -*- coding: utf-8 -*-
"""扩展清单校验、依赖探测与前置扩展（`requires`）规范化。

manifest.json 字段说明：
  - id / version / entry / ext_api (1..2) / core_min
  - tier（或兼容字段 edition_tier）：community | official | pro | internal
  - deps：Python 第三方包依赖（`importlib.util.find_spec` 探测）
  - requires：依赖的其他本地扩展（如 `["browser-host>=1.0"]`），按 DAG 拓扑装载
  - sub_features：可选子能力开关名列表
  - data_subdir：兼容旧数据目录名（默认同 id）
"""
from __future__ import annotations

import importlib.util
import json
import re
from pathlib import Path
from typing import Any

from .sdk import EXT_API_VERSION

ID_RX = re.compile(r"^[a-z0-9][a-z0-9_-]{1,31}$")
ENTRY_RX = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_.]*:[a-zA-Z_][a-zA-Z0-9_]*$")
REQ_RX = re.compile(r"^([a-z0-9][a-z0-9_-]{1,31})(?:\s*>=\s*([0-9][0-9.]*))?$")
VALID_TIERS = frozenset({"community", "official", "pro", "internal", "standard"})


class ManifestError(ValueError):
    """清单缺失、字段非法或 API 版本不兼容。"""


def parse_version(raw: str) -> tuple[int, ...]:
    nums = re.findall(r"\d+", str(raw or ""))
    return tuple(int(n) for n in nums[:4]) if nums else (0,)


def load_manifest(ext_dir: Path, core_version: str = "") -> dict[str, Any]:
    """读取并校验单个扩展目录的 manifest.json。"""
    path = ext_dir / "manifest.json"
    if not path.is_file():
        raise ManifestError(f"缺少 manifest.json：{ext_dir.name}")
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeDecodeError) as exc:
        raise ManifestError(f"manifest.json 无法解析：{exc}") from exc
    if not isinstance(raw, dict):
        raise ManifestError("manifest.json 顶层必须是 JSON 对象")

    ext_id = str(raw.get("id") or "").strip()
    if not ID_RX.match(ext_id):
        raise ManifestError(f"扩展 id 非法（需 2–32 位小写字母/数字/-/_）：{ext_id!r}")

    version = str(raw.get("version") or "").strip()
    if not version:
        raise ManifestError(f"扩展 {ext_id} 缺少 version 字段")

    ext_api = int(raw.get("ext_api") or 1)
    if ext_api > EXT_API_VERSION or ext_api < 1:
        raise ManifestError(
            f"扩展 {ext_id} 需要 ext_api={ext_api}，当前主干仅支持 1..{EXT_API_VERSION}")

    core_min = str(raw.get("core_min") or "").strip()
    if core_min and core_version and parse_version(core_version) < parse_version(core_min):
        raise ManifestError(
            f"扩展 {ext_id} 需要主干版本 >= {core_min}（当前 {core_version}）")

    entry = str(raw.get("entry") or f"{ext_id.replace('-', '_')}_ext:register").strip()
    if not ENTRY_RX.match(entry):
        raise ManifestError(f"扩展 {ext_id} 入口格式非法（应为 module:func）：{entry!r}")

    tier = str(raw.get("tier") or raw.get("edition_tier") or "community").strip().lower()
    if tier not in VALID_TIERS:
        tier = "community"
    return {
        "id": ext_id,
        "name": str(raw.get("name") or ext_id).strip(),
        "version": version,
        "release_version": str(raw.get("release_version") or "").strip(),
        "description": str(raw.get("description") or "").strip(),
        "ext_api": ext_api,
        "core_min": core_min,
        "entry": entry,
        "deps": _normalize_deps(raw.get("deps")),
        "requires": _normalize_requires(raw.get("requires")),
        "tier": tier,
        "edition_tier": tier,
        "data_subdir": str(raw.get("data_subdir") or ext_id).strip(),
        "sub_features": [str(s).strip() for s in (raw.get("sub_features") or []) if str(s).strip()],
    }


def _normalize_deps(raw: Any) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    if not isinstance(raw, list):
        return out
    for item in raw:
        if isinstance(item, str) and item.strip():
            pkg = item.strip()
            mod = re.split(r"[<>=!~;\s\[]", pkg, maxsplit=1)[0].replace("-", "_")
            out.append({"import": mod, "package": pkg})
        elif isinstance(item, dict):
            mod = str(item.get("import") or item.get("module") or "").strip()
            pkg = str(item.get("package") or mod).strip()
            if mod:
                out.append({"import": mod, "package": pkg or mod})
    return out


def _normalize_requires(raw: Any) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    if not isinstance(raw, list):
        return out
    for item in raw:
        if isinstance(item, str) and item.strip():
            m = REQ_RX.match(item.strip())
            if not m:
                raise ManifestError(f"requires 格式非法（示例 browser-host>=1.0）：{item!r}")
            out.append({"id": m.group(1), "min_version": m.group(2) or ""})
        elif isinstance(item, dict):
            rid = str(item.get("id") or "").strip()
            if not ID_RX.match(rid):
                raise ManifestError(f"requires.id 非法：{rid!r}")
            out.append({"id": rid, "min_version": str(item.get("min_version") or "").strip()})
    return out


def check_deps(deps: list[dict[str, str]]) -> list[str]:
    """返回缺失 Python 包依赖列表；全部就绪返回空列表。"""
    missing: list[str] = []
    for item in deps:
        mod = item["import"]
        try:
            found = importlib.util.find_spec(mod) is not None
        except (ImportError, ValueError, AttributeError):
            found = False
        if not found:
            missing.append(item["package"])
    return missing
