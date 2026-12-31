# -*- coding: utf-8 -*-
"""仙宫云 GPU 的 HTTP 门面（AGENTS 13.10）：配置/令牌/抢卡/销毁/排期/通知测试。

全部同步 ``def``（R7）：上游 HTTP 与落盘都在线程池里跑。鉴权走现有中间件，
不新增无鉴权监听（R6）；破坏性操作（销毁/关机）要求 ``confirm:true``。
错误形状统一 FastAPI ``detail`` 中文：参数问题 400、任务冲突 409、上游失败 502。
"""
from __future__ import annotations

from fastapi import APIRouter, Body, HTTPException

from . import xgy_manager, xgy_store

router = APIRouter(prefix="/api/xiangongyun")
NO_TOKEN = "还没配置仙宫云访问令牌"


def _mgr():
    return xgy_manager.manager


def _call(fn):
    """统一错误映射：ConflictError→409、ValueError→400、上游 XgyError→502。"""
    try:
        return fn()
    except xgy_manager.ConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:  # noqa: BLE001 - 带 kind 的是上游错误，其余照抛
        if getattr(exc, "kind", None):
            raise HTTPException(status_code=502, detail=str(exc)) from exc
        raise


def _require_token() -> None:
    if not _mgr().has_token():
        raise HTTPException(status_code=400, detail=NO_TOKEN)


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
        return {"ok": True, "has_token": _mgr().has_token()}
    return _call(apply)


@router.get("/status")
def get_status():
    return _mgr().status()


@router.get("/balance")
def get_balance():
    _require_token()
    def query():
        client = _mgr().make_client()
        balance = float(client.balance())
        _mgr().note_balance(balance)
        whoami, whoami_error = None, None
        try:
            whoami = client.whoami()
        except Exception as exc:  # noqa: BLE001 - whoami 失败不挡余额
            whoami_error = str(exc)
        return {"balance": balance, "whoami": whoami, "whoami_error": whoami_error}
    return _call(query)


@router.get("/instances")
def get_instances():
    _require_token()
    return _call(lambda: {"instances": _mgr().make_client().instances() or []})


@router.get("/images")
def get_images():
    _require_token()
    return _call(lambda: {"images": _mgr().make_client().images() or []})


@router.get("/image")
def get_image(id: str = ""):
    """按 ID 或详情页链接核对镜像，回显平台登记的名称与类型（设置页「校验」用）。"""
    _require_token()
    image_id = xgy_store.extract_image_id(id)
    if not image_id:
        raise HTTPException(status_code=400,
                            detail="镜像 ID 格式不对：粘贴镜像详情页链接或 UUID")
    def probe():
        img = _mgr().make_client().image(image_id)
        if not img:
            raise HTTPException(status_code=404,
                                detail="仙宫云找不到这个镜像：核对镜像 ID 是否抄全")
        keep = ("id", "name", "image_type", "price", "size", "status", "data_center_id")
        return {"image": {k: img.get(k) for k in keep if k in img}}
    return _call(probe)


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


@router.post("/shutdown")
def post_shutdown(payload: dict = Body(default={})):
    _require_confirm(payload, "关机")
    mode = str(payload.get("mode") or "").strip()
    if not mode:
        raise HTTPException(status_code=400, detail="缺少关机模式 mode")
    return _call(lambda: _mgr().shutdown(mode))


@router.post("/boot")
def post_boot():
    return _call(lambda: _mgr().boot())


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
