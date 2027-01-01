# -*- coding: utf-8 -*-
"""资产库「提示词模板」的用户删除（隐藏）与恢复状态。

内置模板仍在 `asset_templates.py` 只读数据层；用户删除仅写入
`DATA_DIR/asset_templates_hidden.json`（tmp + os.replace 原子落盘，AGENTS R2），
可随时恢复，不改动源码、不影响旧链接渲染。
"""
from __future__ import annotations

import json
import os
import tempfile
import threading
from pathlib import Path
from typing import Iterable

from . import config

_LOCK = threading.Lock()
_FILENAME = "asset_templates_hidden.json"


def _state_path() -> Path:
    return config.DATA_DIR / _FILENAME


def _read_state_locked() -> tuple[list[str], dict[str, str]]:
    path = _state_path()
    if not path.is_file():
        return [], {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return [], {}
    if isinstance(raw, list):
        return sorted({str(x).strip() for x in raw if str(x or "").strip()}), {}
    if not isinstance(raw, dict):
        return [], {}
    items = raw.get("hidden") if isinstance(raw.get("hidden"), list) else []
    hidden = sorted({str(x).strip() for x in items if str(x or "").strip()})
    previews_raw = raw.get("previews") if isinstance(raw.get("previews"), dict) else {}
    previews: dict[str, str] = {}
    for k, v in previews_raw.items():
        key = str(k or "").strip()
        val = str(v or "").strip()
        if key and val and _is_safe_preview_url(val):
            previews[key] = val
    return hidden, previews


def _write_state_locked(ids: Iterable[str], previews: dict[str, str]) -> list[str]:
    clean = sorted({str(x).strip() for x in ids if str(x or "").strip()})
    clean_pv = {
        str(k).strip(): str(v).strip()
        for k, v in sorted(previews.items())
        if str(k or "").strip() and str(v or "").strip() and _is_safe_preview_url(str(v).strip())
    }
    path = _state_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps({"hidden": clean, "previews": clean_pv}, ensure_ascii=False, indent=2)
    fd, tmp_name = tempfile.mkstemp(prefix=".tpl_hidden_", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(payload)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return clean


def _is_safe_preview_url(url: str) -> bool:
    if not url or "\\" in url or ".." in url.split("?", 1)[0]:
        return False
    clean = url.split("?", 1)[0].split("#", 1)[0]
    return clean.startswith(("/assets/input/", "/assets/output/", "/static/"))


def normalize_preview_url(raw: str) -> str:
    val = str(raw or "").strip()
    if not val:
        return ""
    if not _is_safe_preview_url(val):
        raise ValueError("预览图仅支持本站 /assets/ 或 /static/ 图片路径")
    return val


def hidden_ids() -> list[str]:
    with _LOCK:
        hidden, _ = _read_state_locked()
        return hidden


def hide(template_id: str, valid_ids: set[str]) -> list[str]:
    tid = str(template_id or "").strip()
    if not tid or tid not in valid_ids:
        raise KeyError(tid)
    with _LOCK:
        hidden, previews = _read_state_locked()
        cur = set(hidden)
        cur.add(tid)
        return _write_state_locked(cur, previews)


def hide_batch(template_ids: list, valid_ids: set[str]) -> dict:
    if not isinstance(template_ids, list):
        raise ValueError("ids 必须是数组")
    removed: list[str] = []
    missing: list[str] = []
    with _LOCK:
        hidden, previews = _read_state_locked()
        cur = set(hidden)
        for raw in template_ids:
            tid = str(raw or "").strip()
            if not tid:
                continue
            if tid not in valid_ids:
                missing.append(tid)
                continue
            cur.add(tid)
            removed.append(tid)
        saved = _write_state_locked(cur, previews)
    return {"removed": removed, "missing": missing, "hidden": saved, "hidden_count": len(saved)}


def restore(template_id: str) -> list[str]:
    tid = str(template_id or "").strip()
    with _LOCK:
        hidden, previews = _read_state_locked()
        cur = set(hidden)
        cur.discard(tid)
        return _write_state_locked(cur, previews)


def restore_all() -> list[str]:
    with _LOCK:
        _, previews = _read_state_locked()
        return _write_state_locked([], previews)


def set_preview(template_id: str, raw_url: str, valid_ids: set[str]) -> str:
    tid = str(template_id or "").strip()
    if not tid or tid not in valid_ids:
        raise KeyError(tid)
    url = normalize_preview_url(raw_url)
    with _LOCK:
        hidden, previews = _read_state_locked()
        if url:
            previews[tid] = url
        else:
            previews.pop(tid, None)
        _write_state_locked(hidden, previews)
    return url


def clear_preview(template_id: str) -> None:
    tid = str(template_id or "").strip()
    with _LOCK:
        hidden, previews = _read_state_locked()
        if previews.pop(tid, None) is not None:
            _write_state_locked(hidden, previews)


def _attach_preview(tpl: dict, previews: dict[str, str]) -> dict:
    item = dict(tpl)
    custom = previews.get(str(item.get("id") or ""), "")
    item["preview"] = custom or str(item.get("preview") or "")
    item["has_custom_preview"] = bool(custom)
    return item


def list_response(all_templates: list[dict], include_hidden: bool = False) -> dict:
    """按隐藏集合拆分可见模板与已删除模板，并附加预览图地址。"""
    with _LOCK:
        hidden_list, previews = _read_state_locked()
    hidden_set = set(hidden_list)
    visible = [_attach_preview(t, previews) for t in all_templates if str(t.get("id") or "") not in hidden_set]
    hidden = [_attach_preview(t, previews) for t in all_templates if str(t.get("id") or "") in hidden_set]
    out: dict = {"templates": visible, "hidden_count": len(hidden)}
    if include_hidden:
        out["hidden"] = hidden
    return out
