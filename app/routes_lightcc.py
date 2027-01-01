# -*- coding: utf-8 -*-
"""LightCC GPU 的 HTTP 门面（AGENTS 13.11）：配置/密钥/余额/镜像/抢卡/销毁/排期/通知测试。

全部同步 ``def``（R7）；上游 HTTP 与落盘都在线程池里跑。鉴权走现有中间件，
破坏性操作（销毁/关机）要求 ``confirm:true``。
"""
from __future__ import annotations

from fastapi import APIRouter, Body, HTTPException

from . import lcc_manager

router = APIRouter(prefix="/api/lightcc")
NO_KEY = "还没配置 LightCC API 密钥"


def _mgr():
    return lcc_manager.manager


def _call(fn):
    try:
        return fn()
    except lcc_manager.ConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:  # noqa: BLE001 - 带 kind 的是上游错误，其余照抛
        if getattr(exc, "kind", None):
            raise HTTPException(status_code=502, detail=str(exc)) from exc
        raise


def _require_key() -> None:
    if not _mgr().has_api_key():
        raise HTTPException(status_code=400, detail=NO_KEY)


def _require_confirm(payload: dict, action: str) -> None:
    if payload.get("confirm") is not True:
        raise HTTPException(status_code=400,
                            detail=f"{action}需要 confirm:true 确认")


@router.get("/config")
def get_config():
    return _call(lambda: _mgr().store().public())


@router.put("/config")
def put_config(payload: dict = Body(default={})):
    patch = payload.get("patch") if isinstance(payload.get("patch"), dict) else payload
    def apply():
        _mgr().store().update_config(patch)
        return _mgr().store().public()
    return _call(apply)


@router.post("/secret")
def post_secret(payload: dict = Body(default={})):
    name = str(payload.get("name") or "").strip()
    if not name:
        raise HTTPException(status_code=400, detail="缺少密钥名 name")
    def apply():
        _mgr().store().set_secret(name, str(payload.get("value") or ""))
        return {"ok": True, "has_api_key": _mgr().has_api_key()}
    return _call(apply)


@router.get("/status")
def get_status():
    return _mgr().status()


@router.get("/balance")
def get_balance():
    _require_key()
    def query():
        client = _mgr().make_client()
        detail = client.balance_detail()
        balance = float(detail.get("balance") or 0)
        _mgr().note_balance(balance)
        return {"balance": balance, "detail": detail}
    return _call(query)


@router.get("/instances")
def get_instances():
    _require_key()
    return _call(lambda: {"instances": _mgr().make_client().instances() or []})


@router.get("/images")
def get_images():
    _require_key()
    return _call(lambda: {"images": _mgr().make_client().images() or []})


@router.get("/available-gpus")
def get_available_gpus(image_id: int | None = None):
    _require_key()
    iid = image_id or _mgr().store().load().get("image_id") or 6
    return _call(lambda: {"gpus": _mgr().make_client().available_gpus(iid) or []})


@router.get("/gpu-price")
def get_gpu_price(gpu_model: str, gpu_count: int = 1, video_memory: str = "24G"):
    _require_key()
    return _call(lambda: _mgr().make_client().gpu_price(gpu_model, gpu_count, video_memory))


@router.get("/app-link")
def get_app_link(a_id: str, link_type: int = 1):
    _require_key()
    return _call(lambda: {"url": _mgr().make_client().app_link(link_type, a_id)})


@router.post("/grab")
def post_grab(payload: dict = Body(default={})):
    overrides = payload.get("overrides")
    if not isinstance(overrides, dict):
        overrides = {k: v for k, v in payload.items() if k != "overrides"}
    return _call(lambda: {"ok": True, "job": _mgr().start_grab(overrides or None)})


@router.post("/grab/cancel")
def post_grab_cancel():
    return _call(lambda: _mgr().cancel())


@router.post("/destroy")
def post_destroy(payload: dict = Body(default={})):
    _require_confirm(payload, "销毁实例")
    result = _call(lambda: _mgr().destroy_now(str(payload.get("reason") or "手动销毁")))
    if not result.get("ok"):
        raise HTTPException(status_code=502,
                            detail=result.get("error") or "销毁失败")
    return result


@router.post("/stop")
def post_stop(payload: dict = Body(default={})):
    _require_confirm(payload, "关机")
    return _call(lambda: _mgr().stop())


@router.post("/start")
def post_start():
    return _call(lambda: _mgr().start())


@router.post("/schedule")
def post_schedule(payload: dict = Body(default={})):
    if payload.get("cancel") is True:
        return _call(lambda: _mgr().cancel_destroy())
    if payload.get("extend_hours") is not None:
        return _call(lambda: _mgr().extend(payload["extend_hours"]))
    if payload.get("destroy_at") is not None:
        return _call(lambda: _mgr().set_destroy_at(payload["destroy_at"]))
    raise HTTPException(status_code=400,
                        detail="排期需要 destroy_at / extend_hours / cancel:true 之一")


@router.post("/notify/test")
def post_notify_test(payload: dict = Body(default={})):
    channel = str(payload.get("channel") or "").strip()
    if not channel:
        raise HTTPException(status_code=400, detail="缺少通知渠道 channel")
    return _call(lambda: _mgr().notify_test(channel))
