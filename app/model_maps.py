# -*- coding: utf-8 -*-
"""按执行端点分开的模型改名表。

为什么要有这一层：
  `.env` 的 `SIMPLE_MODEL_MAP` 是**一台机器**的命名表 —— 写的是「这台机器上那些文件
  到底叫什么」。接到云端 ComfyUI（官方镜像）时，那台机器只有几十个预制模型，
  名字完全是另一套；拿本机的表去提交，`ensure_known` 会把每一条都判成「ComfyUI 不认」。
  可这不代表配置写错了，只代表「这份工作流不是为这台机器准备的」。

  一份全局表只能伺候一台机器：换端点要改 `.env` 再重启，改回来再改一次。
  所以全局表继续留在 `.env`（老配置一个字不用动），端点专属的改名表放这里，
  按 endpoint id 分店，任务提交时按当前选中的端点挑表。

键的写法与全局表一致，两种都认：
  * 占位符：`model-unet-6.safetensors`
  * 本机真实文件名：`Qwen\\qwen_image_2.1_int8_convrot.safetensors`
值必须是**该端点** ComfyUI 认的名字（子目录用 `\\` 分隔，按 ComfyUI 的候选清单写）。

没配端点表的端点一行不读，行为与改造前完全一致。
"""
from __future__ import annotations

import json
import os
import tempfile
import threading
from typing import Any

from . import config, diag

VERSION = 1
NAME = "model_maps.json"

_LOCK = threading.RLock()
_CACHE: dict[str, Any] = {"path": "", "mtime": -1.0, "data": None}


def path() -> "os.PathLike[str] | str":
    return config.DATA_DIR / NAME


def _empty() -> dict:
    return {"version": VERSION, "endpoints": {}}


def _normalize(raw: Any) -> dict:
    data = _empty()
    if not isinstance(raw, dict):
        return data
    endpoints = raw.get("endpoints")
    if not isinstance(endpoints, dict):
        return data
    for eid, table in endpoints.items():
        if not isinstance(table, dict):
            continue
        clean: dict[str, str] = {}
        for key, value in table.items():
            key, value = str(key or "").strip(), str(value or "").strip()
            if key and value:
                clean[key] = value
        if clean:
            data["endpoints"][str(eid)] = clean
    return data


def load() -> dict:
    """整份读一遍，按 mtime 缓存：改文件不用重启服务。"""
    target = path()
    try:
        mtime = os.stat(target).st_mtime
    except OSError:
        return _empty()
    cache = _CACHE
    if cache["path"] == str(target) and cache["mtime"] == mtime and cache["data"]:
        return cache["data"]
    try:
        with open(target, "r", encoding="utf-8") as handle:
            raw = json.load(handle)
    except (OSError, json.JSONDecodeError) as exc:
        # 表坏了不该让生成挂掉：退回「没有端点表」，报错交给体检脚本
        diag.note("model_maps.load", exc)
        raw = None
    data = _normalize(raw)
    with _LOCK:
        cache.update({"path": str(target), "mtime": mtime, "data": data})
    return data


def table(endpoint_id: str) -> dict[str, str]:
    """某个端点的改名表；没配过就是空表。"""
    if not endpoint_id:
        return {}
    rows = load()["endpoints"].get(str(endpoint_id)) or {}
    return dict(rows)


def save(endpoint_id: str, rows: dict[str, str]) -> dict:
    """写回一个端点的表（保留其它端点）。原子写，避免半份 JSON 把服务读崩。"""
    eid = str(endpoint_id or "").strip()
    if not eid:
        raise ValueError("endpoint_id 不能为空")
    data = load()
    clean = _normalize({"endpoints": {eid: rows}})
    if clean["endpoints"]:
        data["endpoints"][eid] = clean["endpoints"][eid]
    else:
        data["endpoints"].pop(eid, None)
    target = path()
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(target.parent), suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
        os.replace(tmp, target)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    with _LOCK:
        _CACHE.update({"path": str(target), "mtime": -1.0, "data": None})
    return data
