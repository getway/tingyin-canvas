# -*- coding: utf-8 -*-
"""访问鉴权的设置接口（`/api/auth/*`）。

三个动作：读状态、改开关 + 用户名密码、管 API Key。中间件（`main.py`）负责
真正拦住请求；这里不判断权限——开启之后，连这些接口本身也要先过凭据，
所以「谁能改」不需要另写一套规则。

关闭状态下谁都能调 POST：本机单用户，本来就没人竞争这把开关；写成「必须先
登录才能设置密码」反而会绕成死循环（第一次哪来的密码）。跨站写已被中间件
的 Origin 闸拦在外面（浏览器替别的网站发 POST 是关闭态下唯一的现实威胁）。

API Key 管理的口径：
- `GET /api/auth/keys` 只回指纹（摘要前 8 位），明文找不回来是**特性**——
  「能查回明文的钥匙库」等于没存哈希；
- `POST /api/auth/keys` 明文只在创建响应里出现一次；
- 吊销找不到 id 就 404，不做静默成功（用户该知道「这把钥匙本来就不在」）。
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Body, HTTPException

from . import auth_guard

router = APIRouter()


@router.get("/api/auth/config")
async def auth_config():
    """设置面板读状态：不含密码、不含派生值。"""
    return auth_guard.view()


@router.post("/api/auth/config")
async def auth_update(payload: dict[str, Any] = Body(default={})):
    try:
        auth_guard.update(payload)
    except auth_guard.ConfigError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return auth_guard.view()


@router.get("/api/auth/keys")
async def auth_keys_list():
    """已登记的 API Key：指纹清单，明文永不回传。"""
    return auth_guard.keys_view()


@router.post("/api/auth/keys")
async def auth_key_create(payload: dict[str, Any] = Body(default={})):
    """新建 API Key：明文只在这一次响应里出现，之后只能吊销重建。"""
    try:
        return auth_guard.key_create(payload)
    except auth_guard.ConfigError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.delete("/api/auth/keys/{key_id}")
async def auth_key_revoke(key_id: str):
    """吊销一枚 API Key：立即生效（校验每次都读盘），不需要重启。"""
    try:
        return auth_guard.key_revoke(key_id)
    except KeyError:
        raise HTTPException(status_code=404, detail="没有这把 API Key") from None
    except auth_guard.ConfigError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
