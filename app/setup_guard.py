# -*- coding: utf-8 -*-
"""首次设置闸：远程镜像第一次进来，先「选数据目录（可顺带设管理员密码）」才放行。

这个闸**默认关**（`SIMPLE_SETUP_WIZARD=0`）
-------------------------------------------
本机与局域网的小规模部署要保持「clone 即用、零配置能进」（R6）——那是这个项目的
立身方式。所以默认连远程也不主动拦：要不要走向导，是部署方的一个配置决定，不是
代码替用户决定。

打开后（`SIMPLE_SETUP_WIZARD=1`）只拦「未完成过设置 + 非回环来源」
----------------------------------------------------------------
- 回环永不拦：本机开发不该因为镜像里带了开关就被挡在门外；
- 只有在真的对外开了监听（`SIMPLE_ALLOW_REMOTE=1` 或「服务监听」改成非回环）时
  才可能命中，否则远程请求在 Host 闸（421）就回去了；
- 密码那一步**可以跳过**：跳过就是不设账号，之后随时在「设置 → 常规」补上。
  跳过意味着这台机器谁拿到地址都能进，所以向导会把这句话原件写在页面上。

状态存哪
--------
`<数据目录>/setup.json`，与 `auth.json` 同一层、同一套原子写。放**数据目录**而不是
配置目录，因为它得跟着数据走：`home_move` 只复制 data / assets / workflows，用户
换了数据根不该被要求再做一次设置；容器里数据目录一般是挂载卷，重建容器也还在。

和鉴权的关系
------------
这里**不自己存密码**：走 `auth_guard.update()`，PBKDF2 派生与原子写都只有一份实现。
本模块只回答两个问题——「这台部署算不算已经设置过」「这条请求要不要先送去设置页」。
"""
from __future__ import annotations

import json
import os
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Optional

from . import config

LOCK = threading.RLock()
_HOME_SOURCES_PINNED = ("env", "dotenv")     # 这两层写死的数据根，界面上改不了

# 回环客户端的判定：形状齐全就够了，不做 DNS 反查（反查会拖慢每个请求，而且
# 攻击者本来就是用「别人的域名解析到 127.0.0.1」这种手法，反查帮不上忙）。
_LOOPBACK = {"127.0.0.1", "::1", "localhost", "::ffff:127.0.0.1"}


def path() -> Path:
    return config.DATA_DIR / "setup.json"


def _load() -> dict[str, Any]:
    file = path()
    empty = {"done": False, "done_at": 0, "by": "", "home": "", "auth": "", "version": 0}
    if not file.is_file():
        return empty
    try:
        data = json.loads(file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return empty
    if not isinstance(data, dict):
        return empty
    return {
        "done": bool(data.get("done")),
        "done_at": int(data.get("done_at") or 0),
        "by": str(data.get("by") or "")[:40],
        "home": str(data.get("home") or ""),
        # 收尾时密码那步的结果："set" 设了 / "skipped" 跳过了 / "" 早于这个字段的旧记录
        "auth": str(data.get("auth") or "")[:16],
        "version": int(data.get("version") or 0),
    }


def _persist(data: dict[str, Any]) -> None:
    """原子写（tmp + replace）：半截 JSON 会让下次启动误判成「没设置过」。"""
    file = path()
    file.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(data, ensure_ascii=False, indent=2)
    fd, tmp = tempfile.mkstemp(dir=str(file.parent), prefix=".setup-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, file)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def done() -> bool:
    """这台部署算不算「已设置过」。读盘，不缓存：设置页点完就得立刻生效。"""
    return bool(_load()["done"])


def wizard_on() -> bool:
    """向导开没开。默认关（`SIMPLE_SETUP_WIZARD=0`）：关着时这个模块不拦任何人。"""
    return bool(getattr(config, "SETUP_WIZARD", False))


def auth_state() -> str:
    """密码那步的结果：set / skipped / none（没走过向导或旧记录）。"""
    record = _load()
    if record["auth"] in {"set", "skipped"}:
        return record["auth"]
    from . import auth_guard

    return "set" if auth_guard.view()["has_password"] else "none"


def mark_done(by: str = "setup", auth: str = "") -> dict[str, Any]:
    """记下「设置完成」。之后远程请求不再被送去设置页。

    `auth` 只记那一步的选择（set / skipped），**不代替** `auth_guard` 的开关状态：
    真正决定要不要登录框的永远只有 `auth.json`。
    """
    with LOCK:
        data = _load()
        data.update(done=True, done_at=int(time.time() * 1000), home=str(config.HOME_ROOT),
                    by=str(by or "setup")[:40], auth=str(auth or "")[:16])
        data["version"] = int(data.get("version") or 0) + 1
        _persist(data)
        return data


def reset() -> None:
    """删掉状态 = 回到「没设置过」。只给用例与自救用（远程会重新被要求设置）。"""
    with LOCK:
        try:
            path().unlink()
        except (OSError, SystemExit):
            pass


def is_loopback(host: str) -> bool:
    raw = (host or "").strip().lower().strip("[]")
    if raw.startswith("::ffff:"):        # IPv4-mapped IPv6：容器里常见
        raw = raw[7:]
    return raw in _LOOPBACK or raw.startswith("127.")


def remote_open() -> bool:
    """这台部署有没有真的对外开监听。没开的话远程请求在 Host 闸就回去了。"""
    from . import net_config

    return bool(config.ALLOW_REMOTE or net_config.external_listen())


def client_host(request: Any) -> str:
    return str(getattr(getattr(request, "client", None), "host", "") or "")


def required(request: Any) -> bool:
    """这条请求要不要先去设置页。

    **开关关着就恒 False**：默认部署不会因为「换了台机器 / 从局域网打开」突然多出
    一步填表。开关打开后仍守两条边界：已完成设置的放行；回环来源放行（本机零配置）。

    `host` 为空（Starlette 的 TestClient 老版本、Unix socket）按本机处理：
    拿不到来源时宁可放行——把它当远程会让「本机连得上但设置页也进不去」这种
    死锁出现，而本机本来就是零配置的形态。
    """
    if not wizard_on():
        return False
    if done():
        return False
    if not remote_open():
        return False
    host = client_host(request)
    return bool(host) and not is_loopback(host)


def can_move() -> bool:
    """界面上还能不能改数据目录。"""
    return config.HOME_SOURCE not in _HOME_SOURCES_PINNED


def pinned_reason() -> str:
    """不能改时给用户看的原话（能改就是空串）。"""
    if config.HOME_SOURCE == "env":
        return ("数据目录由环境变量 SIMPLE_HOME 指定（当前 %s）。"
                "要换位置就改这个变量，界面上改不动。" % config.HOME_ROOT)
    if config.HOME_SOURCE == "dotenv":
        return ("数据目录由 .env 里的 SIMPLE_HOME 指定（当前 %s）。"
                "要换位置就改那一行，界面上改不动。" % config.HOME_ROOT)
    return ""


def view(request: Optional[Any] = None) -> dict[str, Any]:
    """给首次设置页 / 设置页的一次性快照。**不返回任何凭据**。"""
    from . import auth_guard, home_pointer

    record = _load()
    auth = auth_guard.view()
    return {
        "done": bool(record["done"]),
        "done_at": record["done_at"],
        "wizard": wizard_on(),
        "required": required(request) if request is not None else False,
        "auth_state": auth_state(),
        "home": str(config.HOME_ROOT),
        "home_source": config.HOME_SOURCE,
        "home_pinned": not can_move(),
        "home_note": pinned_reason(),
        "pointer": home_pointer.status(),
        "remote_open": remote_open(),
        "loopback": is_loopback(client_host(request)) if request is not None else True,
        "desktop": os.environ.get("LIBTVS_DESKTOP") == "1",
        "auth": {
            "enabled": auth["enabled"],
            "has_password": auth["has_password"],
            "username": auth["username"],
            "min_password": auth["min_password"],
        },
    }
