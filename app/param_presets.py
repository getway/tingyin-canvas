# -*- coding: utf-8 -*-
"""用户参数预设：把模型应用页调好的一组参数存下来，下次一键套用。

与模板契约里的默认值是两回事：契约默认值是模板作者定的、随模板走；
这里是用户自己的常用组合（「竖屏人像」「快速草稿」），按 model_id 分开
存 ``data/param_presets.json``（用户数据，不入库）。只存标量参数值，
不存素材槽文件——素材是每次生成的内容，预设里记文件名只会套错图。
"""
from __future__ import annotations

import json
import os
import time
import uuid
from typing import Any

from . import config

NAME = "param_presets.json"
MAX_PER_MODEL = 50
MAX_PARAMS = 80


class PresetError(ValueError):
    """预设请求不合法，路由层转 400。"""


def _path():
    return config.DATA_DIR / NAME


def _load() -> dict:
    try:
        with open(_path(), "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, json.JSONDecodeError):
        return {"version": 1, "models": {}}
    if not isinstance(data, dict) or not isinstance(data.get("models"), dict):
        return {"version": 1, "models": {}}
    return data


def _write(data: dict) -> None:
    target = _path()
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f"{target.name}.{uuid.uuid4().hex[:8]}.tmp")
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(data, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    os.replace(tmp, target)


def _clean_params(params: Any) -> dict:
    if not isinstance(params, dict):
        raise PresetError("预设参数要是一个对象")
    out: dict[str, Any] = {}
    for key, value in list(params.items())[:MAX_PARAMS]:
        name = str(key or "").strip()[:80]
        if not name:
            continue
        if isinstance(value, bool) or isinstance(value, (int, float)):
            out[name] = value
        elif isinstance(value, str):
            out[name] = value[:4000]
        # 数组/对象（素材槽、loras 列表）不进预设，见模块注释
    if not out:
        raise PresetError("这组参数是空的，先调几个参数再保存预设")
    return out


def list_presets(model_id: str) -> list[dict]:
    rows = _load()["models"].get(str(model_id or "")) or []
    return [dict(row) for row in rows if isinstance(row, dict)]


def save_preset(model_id: str, name: str, params: Any) -> dict:
    model_id = str(model_id or "").strip()
    name = str(name or "").strip()[:40]
    if not model_id:
        raise PresetError("缺少 model_id")
    if not name:
        raise PresetError("给预设起个名字")
    clean = _clean_params(params)
    data = _load()
    rows = [row for row in (data["models"].get(model_id) or [])
            if isinstance(row, dict)]
    # 同名覆盖：用户改完参数再存同名预设，意图就是更新它
    rows = [row for row in rows if row.get("name") != name]
    if len(rows) >= MAX_PER_MODEL:
        raise PresetError(f"这个模型的预设已到上限 {MAX_PER_MODEL} 个，先删几个")
    row = {"name": name, "params": clean,
           "updated_at": time.strftime("%Y-%m-%dT%H:%M:%S")}
    rows.append(row)
    data["models"][model_id] = rows
    _write(data)
    return {"ok": True, "preset": row, "presets": rows}


def delete_preset(model_id: str, name: str) -> dict:
    model_id = str(model_id or "").strip()
    name = str(name or "").strip()
    data = _load()
    rows = [row for row in (data["models"].get(model_id) or [])
            if isinstance(row, dict)]
    kept = [row for row in rows if row.get("name") != name]
    if len(kept) == len(rows):
        raise PresetError(f"没有这个预设：{name}")
    if kept:
        data["models"][model_id] = kept
    else:
        data["models"].pop(model_id, None)
    _write(data)
    return {"ok": True, "presets": kept}
