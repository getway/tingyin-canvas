# -*- coding: utf-8 -*-
"""资产元数据路由：别名 / 手动任务模式 / 一句话简介。

  GET    /api/ui-meta                      覆盖表 + 模式分类表（唯一中文名来源）
  GET    /api/ui-meta/assets               全部模型/应用合成后的有效元数据（自动分类也在内）
  GET    /api/ui-meta/asset/{id}           单条（导入确认弹窗用）
  PUT    /api/ui-meta/{id}                 合并补丁；空值 = 清除该字段（恢复原名）
  DELETE /api/ui-meta/{id}                 清空该条全部覆盖

只读写 `data/ui_meta.json`，不上改目录 / 应用库原有存储。全部用普通 `def`（R7）。
"""
from __future__ import annotations

from fastapi import APIRouter, Body, HTTPException

from . import gen_catalog, ui_meta, ui_modes

router = APIRouter()


def _row_of(asset_id: str) -> dict | None:
    """按 id 在目录里找条目（隐藏的也找，改名不该只对可见项生效）。"""
    try:
        row = gen_catalog.model(asset_id)
    except Exception:  # noqa: BLE001 - 目录读取失败按「找不到」处理，别让元数据接口连坐 500
        return None
    if row:
        return row
    for item in gen_catalog.models(include_hidden=True):
        if str(item.get("id") or "") == asset_id:
            return item
    return None


@router.get("/api/ui-meta")
def ui_meta_overrides():
    """覆盖表原样返回（只含用户改过的条目）+ 模式分类表。"""
    return {"modes": ui_modes.taxonomy(), "items": ui_meta.items()}


@router.get("/api/ui-meta/assets")
def ui_meta_assets():
    """全部条目的有效元数据：`auto_mode` 自动分类 + 覆盖层合成后的结果。"""
    overrides = ui_meta.items()
    assets: dict[str, dict] = {}
    for row in gen_catalog.models(include_hidden=True):
        mid = str(row.get("id") or "")
        if not mid:
            continue
        assets[mid] = ui_meta.effective(row, overrides.get(mid))
    return {"modes": ui_modes.taxonomy(), "assets": assets}


@router.get("/api/ui-meta/asset/{asset_id:path}")
def ui_meta_asset(asset_id: str):
    row = _row_of(asset_id)
    if not row:
        raise HTTPException(status_code=404, detail="目录里没有这条模型 / 应用")
    item = ui_meta.items().get(asset_id) or {}
    return {"modes": ui_modes.taxonomy(), "asset": ui_meta.effective(row, item)}


@router.put("/api/ui-meta/{asset_id:path}")
def ui_meta_put(asset_id: str, payload: dict = Body(default={})):
    try:
        item = ui_meta.update(asset_id, payload)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    row = _row_of(asset_id)
    return {"id": asset_id, "item": item,
            "asset": ui_meta.effective(row, item) if row else None}


@router.delete("/api/ui-meta/{asset_id:path}")
def ui_meta_delete(asset_id: str):
    try:
        removed = ui_meta.reset(asset_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    row = _row_of(asset_id)
    return {"id": asset_id, "removed": removed,
            "asset": ui_meta.effective(row, {}) if row else None}
