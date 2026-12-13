# -*- coding: utf-8 -*-
"""首次设置：`/setup` 页面背后的三个接口。

分工很窄——这个模块只管「收参数 → 交给已有的实现 → 回话」：

| 步骤 | 接口 | 真正干活的 |
| --- | --- | --- |
| 选数据目录 | `POST /api/setup/home` | `home_move.run`（复制）+ `home_pointer.write`（写指针） |
| 设管理员密码 | `POST /api/setup/account` | `auth_guard.update`（PBKDF2 + 原子写） |
| 收尾 | `POST /api/setup/finish` | `setup_guard.mark_done` |

三条都不在这里另写一份校验：密码强度在 `auth_guard`、目标目录在 `home_move`，
这里只把它们的错误翻成 400 + 用户看得懂的中文。

**只有未完成设置时才免鉴权**（`main._auth_needed`）：设密码之前不可能有凭据，
把设置接口关在鉴权后面等于谁都进不来。设置完成那一刻起，这些接口重新归鉴权管。

`GET /api/setup` 是页面渲染用的快照，可以在任何时候读——它只回状态，不回凭据。
"""
from __future__ import annotations

from pathlib import Path

from fastapi import APIRouter, Body, HTTPException, Request

from . import auth_guard, config, home_move, home_pointer, setup_guard

router = APIRouter()


@router.get("/api/setup")
def read_setup(request: Request) -> dict:
    """设置页要的全部状态：当前数据根、能不能改、鉴权到哪一步、是不是远程。"""
    return {"ok": True, **setup_guard.view(request)}


@router.post("/api/setup/home")
def pick_home(target: str = Body(..., embed=True),
              migrate: bool = Body(True, embed=True)) -> dict:
    """把数据复制到 `target` 并写下指针（`migrate=false` 只做预检，不落盘）。

    只复制不删除：旧目录原样留着（R2）。指针**必须在复制成功之后**才写——
    反过来一旦中途失败，下次启动就落到一个空目录，用户看到的是「数据没了」。
    """
    if not setup_guard.can_move():
        raise HTTPException(status_code=400, detail=setup_guard.pinned_reason())
    try:
        result = home_move.run(home_move.resolve_home(), target, migrate=migrate)
    except home_move.MoveError as err:
        raise HTTPException(status_code=400, detail=str(err)) from err
    if not migrate:
        return {"ok": True, **result, "migrated": False, "restart_needed": False}

    home_pointer.write(Path(result["target"]))
    return {
        "ok": True,
        **result,
        "pointer": str(home_pointer.pointer_path()),
        # 数据根是启动期常量，写完指针**下一次启动**才生效；当前进程继续写旧目录。
        "restart_needed": True,
        "effective": str(config.HOME_ROOT),
    }


@router.post("/api/setup/account")
def set_account(username: str = Body("", embed=True),
                password: str = Body("", embed=True),
                confirm: str = Body("", embed=True),
                skip: bool = Body(False, embed=True)) -> dict:
    """设管理员账号：**同时把鉴权打开**；`skip=true` 则一步都不改。

    为什么跳过要单独一个分支而不是「空密码等于跳过」：空密码在 `auth_guard` 里是
    非法输入（有最小长度），把它解释成「跳过」会让「手误没填」变成「这台机器敞着」。
    两个意图必须是两个值。

    跳过时**不动现有凭据**：本来设过密码的部署重新走向导，点跳过不会把密码抹掉，
    只是不新增、不开启。真正决定登录框的永远只有 `auth.json`。
    """
    if skip:
        if password or confirm:
            raise HTTPException(status_code=400, detail="要么设密码，要么跳过，不能同时")
        view = auth_guard.view()
        return {
            "ok": True,
            "skipped": True,
            "username": view["username"],
            "auth_enabled": view["enabled"],
            "note": ("已跳过。这台部署现在**没有登录密码**：任何拿到地址的人都能进来，"
                     "之后可以在「设置 → 常规 → 访问鉴权」补上。"
                     if not view["has_password"] else
                     "已跳过，原来的账号密码保持不变。"),
        }
    if password != confirm:
        raise HTTPException(status_code=400, detail="两次输入的密码不一致")
    try:
        auth_guard.update({
            "username": (username or "").strip() or "admin",
            "password": password,
            "enabled": True,
        })
    except auth_guard.ConfigError as err:
        raise HTTPException(status_code=400, detail=str(err)) from err
    view = auth_guard.view()
    return {
        "ok": True,
        "skipped": False,
        "username": view["username"],
        "auth_enabled": view["enabled"],
        "note": "密码已保存。点「完成」后会弹出浏览器登录框，用这个账号密码进去。",
    }


@router.post("/api/setup/finish")
def finish(request: Request) -> dict:
    """收尾：记下「已设置」，并记下密码那步是设了还是跳过了。

    不再要求「必须先有密码」：向导是远程镜像的**可选**引导，跳过密码是明确允许的
    选择（`SIMPLE_SETUP_WIZARD` 关着时更是连向导都不会出现）。跳过的后果只写在
    返回值里，不替用户拦——但要把话说清楚：这台机器现在谁都能进。
    """
    has_password = bool(auth_guard.view()["has_password"])
    record = setup_guard.mark_done(
        by="remote" if not setup_guard.is_loopback(setup_guard.client_host(request)) else "local",
        auth="set" if has_password else "skipped")
    return {
        "ok": True,
        "done": True,
        "done_at": record["done_at"],
        "home": str(config.HOME_ROOT),
        "auth_enabled": auth_guard.enabled(),
        "auth_state": "set" if has_password else "skipped",
        "note": ("设置完成。浏览器会用刚设的账号密码提示登录。" if has_password else
                 "设置完成。还没有管理员密码：任何拿到这个地址的人都能进来，"
                 "随时可在「设置 → 常规 → 访问鉴权」补上。"),
    }
