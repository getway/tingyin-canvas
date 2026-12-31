# -*- coding: utf-8 -*-
"""渠道的 HTTP 门面（AGENTS 13.1）。

一个渠道 = 一个协议 + 多个 ComfyUI 节点；应用只选渠道，没选就跟随全局默认。
静态路径 ``/test`` 必须写在 ``/{cid}`` 之前，否则会被当成渠道 id。
"""
from __future__ import annotations

from fastapi import APIRouter, Body, HTTPException

from . import channels, config

router = APIRouter()
ERRORS = (channels.ChannelError,)


def _bad(exc: Exception) -> None:
    raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/api/exec-channels")
def list_channels(probe: bool = False):
    """渠道列表 + 全部可用节点 + 全局默认；应用页与渠道页共用这一个接口。

    ``probe=1`` 附带每个渠道的实时状态（在线 / 闲置 / 队列条数），画布的渠道
    弹层用它挑「最闲的那台」。默认不探：渠道页只要配置，不需要为每次翻页付
    一轮网络超时。
    """
    out = channels.listing(probe=probe)
    # 「本地 ComfyUI」预设的预填地址：唯一来源是 config.COMFY_LOCAL_DEFAULT（本机出厂端口），
    # 前端不写死地址；不用 COMFY_URL——.env 可能把它指到云端机器。
    if isinstance(out, dict):
        out["local_default"] = config.COMFY_LOCAL_DEFAULT
    return out


@router.post("/api/exec-channels/test")
def test_channel(payload: dict = Body(default={})):
    """保存前测试地址，不走系统代理。ComfyUI 打 /system_stats，外部 API 验根地址。"""
    try:
        return channels.test_url(
            str(payload.get("url") or payload.get("base") or ""),
            str(payload.get("protocol") or "comfyui"),
            str(payload.get("token") or ""),
            str(payload.get("auth_type") or "bearer"),
            str(payload.get("auth_user") or ""))
    except ERRORS as exc:
        _bad(exc)


@router.post("/api/exec-channels")
def create_channel(payload: dict = Body(default={})):
    """一次请求完成「建渠道 + 加远端节点 + 启用并发池」。"""
    try:
        return channels.create(payload)
    except ERRORS as exc:
        _bad(exc)


@router.put("/api/exec-channels/{cid}")
def update_channel(cid: str, payload: dict = Body(default={})):
    try:
        return channels.update(cid, payload)
    except ERRORS as exc:
        _bad(exc)


@router.post("/api/exec-channels/nodes/{key:path}/enabled")
def toggle_node(key: str, payload: dict = Body(default={})):
    """停用 / 启用单个端点。key 是 ``<插件 id>:<端点 id>``，含冒号所以用 path。

    停用后三处同时生效：渠道展开、应用勾选、素材上传目标都不再包含它
    （都读 ``available_keys()``）。生成任务不会再排到那台机器上。
    """
    try:
        return channels.set_node_enabled(key, bool(payload.get("enabled", True)))
    except ERRORS as exc:
        _bad(exc)


@router.delete("/api/exec-channels/nodes/{key:path}")
def delete_node(key: str):
    """删除单个执行端（释放名额）：池里移除 + 摘掉渠道引用 + 清 Token。

    停用只是不派单；用完的云实例地址要靠这条清掉，否则累计配满后
    新地址加不进来（2026-12-22 全功能测试 P0）。
    """
    try:
        return channels.delete_node(key)
    except ERRORS as exc:
        _bad(exc)


@router.post("/api/exec-channels/{cid}/default")
def default_channel(cid: str):
    """设为全局默认：所有「跟随全局」的应用立即跟着变。"""
    try:
        return channels.set_default(cid)
    except ERRORS as exc:
        _bad(exc)


@router.post("/api/exec-channels/default/reset")
def reset_default_channel():
    """取消钉住的全局默认，回到「跟随执行端配置」（界面说「自动调度」）。

    路径写成两段固定词，别用 ``DELETE /api/exec-channels/default`` ——
    那会和 ``/{cid}`` 的删除撞在同一个形状上，先注册谁就吃掉谁。
    """
    try:
        return channels.clear_default()
    except ERRORS as exc:
        _bad(exc)


@router.delete("/api/exec-channels/{cid}")
def delete_channel(cid: str):
    try:
        return channels.delete(cid)
    except ERRORS as exc:
        _bad(exc)
