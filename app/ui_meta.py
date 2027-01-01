# -*- coding: utf-8 -*-
"""资产元数据覆盖层：展示别名 / 手动任务模式 / 一句话简介。

数据落 ``<数据目录>/ui_meta.json``（R1），写盘 ``tmp + os.replace``（R2），
进程内 ``RLock`` 串行。**只存用户改过的那几条**：键是目录 / 应用里的模型 id，
没有条目就走自动分类与原名 —— 不加一条记录不等于「没配」。

字段（对外用驼峰，与前端一致）：
  userAlias   友好展示名；清空 = 恢复原名
  shortDesc   一句话简介；清空 = 不显示
  mode        手动锁定的任务模式（`ui_modes.MODE_IDS` 之一）
  modeManual  手动锁定标记；为假时忽略 mode、继续用自动分类
"""
from __future__ import annotations

import json
import os
import re
import tempfile
import threading
import time
from typing import Any

from . import config, ui_modes

VERSION = 1
ALIAS_MAX = 40
DESC_MAX = 80
ID_MAX = 200
_LOCK = threading.RLock()
_BAD_CHARS = re.compile(r"[\x00-\x1f\x7f]")


def path():
    return config.UI_META_FILE


def _empty() -> dict[str, Any]:
    return {"version": VERSION, "items": {}}


def _clean_id(asset_id: Any) -> str:
    text = str(asset_id or "").strip()
    if not text or len(text) > ID_MAX or _BAD_CHARS.search(text):
        raise ValueError("模型 id 不合法")
    return text


def load() -> dict[str, Any]:
    """读整份覆盖表；文件缺失或损坏都退回空表，不抛给调用方。"""
    file = path()
    try:
        data = json.loads(file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return _empty()
    if not isinstance(data, dict) or not isinstance(data.get("items"), dict):
        return _empty()
    return {"version": int(data.get("version") or VERSION),
            "items": {str(k): v for k, v in data["items"].items()
                      if isinstance(v, dict) and str(k).strip()}}


def items() -> dict[str, dict]:
    with _LOCK:
        return {str(k): dict(v) for k, v in load()["items"].items()}


def save(data: dict[str, Any]) -> None:
    file = path()
    file.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps({**data, "version": VERSION}, ensure_ascii=False, indent=2)
    fd, tmp = tempfile.mkstemp(dir=str(file.parent), prefix=".ui-meta-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, file)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _text_field(raw: Any, limit: int) -> str:
    text = str(raw if raw is not None else "").strip()
    if _BAD_CHARS.search(text):
        raise ValueError("字段含不可见控制字符")
    if len(text) > limit:
        raise ValueError(f"最多 {limit} 个字")
    return text


def _pick(payload: dict, camel: str, snake: str) -> tuple[bool, Any]:
    """同时接受驼峰与下划线写法；都没写返回 (False, None)。"""
    if camel in payload:
        return True, payload[camel]
    if snake in payload:
        return True, payload[snake]
    return False, None


def _apply(item: dict, payload: dict) -> dict:
    """把一次补丁合进条目；空值表示清除该字段。"""
    out = dict(item)
    has, raw = _pick(payload, "userAlias", "user_alias")
    if has:
        text = _text_field(raw, ALIAS_MAX)
        if text:
            out["userAlias"] = text
        else:
            out.pop("userAlias", None)
    has, raw = _pick(payload, "shortDesc", "short_desc")
    if has:
        text = _text_field(raw, DESC_MAX)
        if text:
            out["shortDesc"] = text
        else:
            out.pop("shortDesc", None)
    has_mode, raw_mode = _pick(payload, "mode", "mode")
    if has_mode:
        mode = str(raw_mode or "").strip()
        if mode and mode not in ui_modes.MODE_IDS:
            raise ValueError("未知的任务模式：" + mode)
        if mode:
            out["mode"] = mode
            has_manual, manual = _pick(payload, "modeManual", "mode_manual")
            out["modeManual"] = True if not has_manual else bool(manual)
        else:
            out.pop("mode", None)
            out.pop("modeManual", None)
    elif _pick(payload, "modeManual", "mode_manual")[0]:
        has_manual, manual = _pick(payload, "modeManual", "mode_manual")
        if out.get("mode"):
            out["modeManual"] = bool(manual)
        else:
            out.pop("modeManual", None)
    if out:
        out["updatedAt"] = int(time.time())
    return out


def update(asset_id: str, payload: dict[str, Any] | None) -> dict:
    """写入一条覆盖；payload 可含 `reset=true` 直接清空该条。返回最新条目（空 dict = 已无覆盖）。"""
    key = _clean_id(asset_id)
    body = payload if isinstance(payload, dict) else {}
    with _LOCK:
        data = load()
        old = data["items"].get(key) or {}
        if body.get("reset"):
            data["items"].pop(key, None)
            save(data)
            return {}
        item = _apply(old, body)
        if item:
            data["items"][key] = item
        else:
            data["items"].pop(key, None)
        save(data)
        return item


def reset(asset_id: str) -> bool:
    key = _clean_id(asset_id)
    with _LOCK:
        data = load()
        existed = data["items"].pop(key, None) is not None
        if existed:
            save(data)
        return existed


def effective(row: dict, item: dict | None = None) -> dict:
    """把目录条目 + 覆盖合成前端要的一份展示口径（自动分类与手动分类都在里面）。"""
    row = row if isinstance(row, dict) else {}
    item = item if isinstance(item, dict) else {}
    auto = ui_modes.classify(row)
    manual = bool(item.get("mode") and item.get("modeManual"))
    mode = str(item["mode"]) if manual else auto["mode"]
    raw_name = str(row.get("label") or row.get("name") or row.get("id") or "")
    alias = str(item.get("userAlias") or "")
    return {
        "id": str(row.get("id") or ""),
        "mode": mode,
        "mode_label": ui_modes.MODE_LABEL.get(mode, mode),
        "auto_mode": auto["mode"],
        "auto_label": auto["label"],
        "mode_manual": manual,
        "mode_reason": "手动锁定" if manual else auto["reason"],
        "kind": ui_modes.MODE_KIND.get(mode, auto["kind"]),
        "user_alias": alias,
        "short_desc": str(item.get("shortDesc") or ""),
        "display_name": alias or raw_name,
        "raw_name": raw_name,
    }
