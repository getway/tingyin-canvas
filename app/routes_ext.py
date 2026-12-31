# -*- coding: utf-8 -*-
"""扩展宿主的只读状态 / UI 装载清单 / 启停开关接口。

安全红线（R21）：这里**绝不**提供上传、下载或远程安装扩展的接口——扩展享有与主干
同级的宿主机 Python 权限，只从本机受控目录或安装包加载。
"""
from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi import APIRouter, Body, HTTPException, Request

from . import config, edition, ext

router = APIRouter(prefix="/api/extensions", tags=["Extensions"])


def _local_only(request: Request) -> None:
    host = request.client.host if request.client else ""
    if host not in ("127.0.0.1", "::1", "testclient"):
        raise HTTPException(status_code=403, detail="扩展启停仅允许本机操作")


@router.get("")
def list_extensions():
    """列出已发现扩展的状态、缺失依赖、安装目录与获取方式。"""
    return {
        "api_version": ext.EXT_API_VERSION,
        "ext_dir": str(Path(config.HOME_ROOT) / "extensions"),
        "pack": edition.mark(),
        "howto": edition.howto(),
        "extensions": ext.registry.list_extensions(),
    }


@router.get("/ui")
def ui_manifest():
    """给前端统一装载器的声明清单（设置栏、页面脚本/样式、渠道弹层、导航前缀）。"""
    return ext.registry.ui_manifest()


@router.post("/{ext_id}/enabled")
def toggle_extension(ext_id: str, request: Request, payload: Any = Body(None)):
    """启用或停用单个本地扩展（重启后生效；停用时立即触发 on_disable 清理）。"""
    _local_only(request)
    body = payload if isinstance(payload, dict) else {}
    if "enabled" not in body:
        raise HTTPException(status_code=400, detail="缺少 enabled 字段")
    subs = body.get("sub_features") if isinstance(body.get("sub_features"), dict) else None
    try:
        return ext.registry.set_enabled(ext_id, bool(body["enabled"]), sub_features=subs)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
