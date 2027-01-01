# -*- coding: utf-8 -*-
"""到本机 / 远端服务的长连接池：轮询复用同一条 TCP，不再每次新建再关。

背景（2026-12-19 实测）：Windows 上主动关闭的连接会进 TIME_WAIT 约 2 分钟，
本机动态端口只有 49152–65535 共 16384 个。以前 ``comfy._client`` 每次调用都
新建一个 ``httpx.Client`` 并在 ``with`` 退出时关掉——一次 800ms 的任务进度
轮询就是 2–3 条新连接，批量并行跑十几条任务时连接速率很快把动态端口打光，
之后 ``connect()`` 直接抛 ``WinError 10048``；连提交失败后的对账查询也建不起
连接，界面就只剩「没能查清是否已入队」。

这里按「目标地址 + 请求头 + 代理 + ``httpx.Client`` 构造器」缓存共享 Client：
- 同一目标的全进程请求共用连接池里的 keep-alive 连接（``httpx.Client`` 多线程可用）；
- 超时不钉在 Client 上，由 ``shared(timeout=...)`` 借出，每次请求传下去；
- 返回的句柄在 ``with`` 退出时不关底层连接，只结束本次借用；
- 缓存上限 ``_MAX_CLIENTS``，满了按最久未用淘汰并关闭。
"""
from __future__ import annotations

import atexit
import threading
from collections import OrderedDict

import httpx

_MAX_CLIENTS = 24
_LOCK = threading.Lock()
_CLIENTS: "OrderedDict[tuple, httpx.Client]" = OrderedDict()


def _key(base_url, headers, proxy_kwargs, follow_redirects, cls_id):
    hdr = tuple(sorted((str(k).lower(), str(v)) for k, v in (headers or {}).items()))
    proxy = tuple(sorted((str(k), repr(v)) for k, v in (proxy_kwargs or {}).items()))
    return (str(base_url or ""), hdr, proxy, bool(follow_redirects), cls_id)


def _build(base_url, headers, proxy_kwargs, follow_redirects):
    kwargs = dict(proxy_kwargs or {})
    kwargs.setdefault("trust_env", False)
    limits = httpx.Limits(max_connections=32, max_keepalive_connections=8,
                          keepalive_expiry=30.0)
    return httpx.Client(base_url=str(base_url or ""), timeout=httpx.Timeout(60.0),
                        limits=limits, headers=headers or None,
                        follow_redirects=bool(follow_redirects), **kwargs)


def _quiet_close(client) -> None:
    try:
        client.close()
    except Exception:  # noqa: BLE001 - 清理失败不该冒泡到请求路径
        pass


class ClientHandle:
    """借来的 Client 句柄：``with`` 不关连接，请求自动带上本次超时。"""

    __slots__ = ("_client", "_timeout")

    def __init__(self, client, timeout=None):
        self._client = client
        self._timeout = timeout

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    @property
    def base_url(self):
        return self._client.base_url

    def request(self, method, url, **kwargs):
        if kwargs.get("timeout") is None and self._timeout is not None:
            kwargs["timeout"] = self._timeout
        return self._client.request(method, url, **kwargs)

    def get(self, url, **kwargs):
        return self.request("GET", url, **kwargs)

    def head(self, url, **kwargs):
        return self.request("HEAD", url, **kwargs)

    def post(self, url, **kwargs):
        return self.request("POST", url, **kwargs)

    def put(self, url, **kwargs):
        return self.request("PUT", url, **kwargs)

    def patch(self, url, **kwargs):
        return self.request("PATCH", url, **kwargs)

    def delete(self, url, **kwargs):
        return self.request("DELETE", url, **kwargs)

    def stream(self, method, url, **kwargs):
        if kwargs.get("timeout") is None and self._timeout is not None:
            kwargs["timeout"] = self._timeout
        return self._client.stream(method, url, **kwargs)

    def __getattr__(self, name):
        return getattr(self._client, name)


def shared(base_url: str = "", *, timeout=None, headers=None, proxy_kwargs=None,
           follow_redirects: bool = False) -> ClientHandle:
    """取（或新建）指向 ``base_url`` 的共享 Client，包成本次调用借用的句柄。"""
    factory = httpx.Client          # 现取：测试会替换 httpx.Client 当替身
    key = _key(base_url, headers, proxy_kwargs, follow_redirects, id(factory))
    with _LOCK:
        client = _CLIENTS.get(key)
        if client is not None:
            _CLIENTS.move_to_end(key)
            return ClientHandle(client, timeout)
    built = _build(base_url, headers, proxy_kwargs, follow_redirects)
    evicted = []
    with _LOCK:
        existing = _CLIENTS.get(key)
        if existing is None:
            _CLIENTS[key] = built
            client = built
            while len(_CLIENTS) > _MAX_CLIENTS:
                _, dead = _CLIENTS.popitem(last=False)
                evicted.append(dead)
        else:
            client = existing
            _CLIENTS.move_to_end(key)
            evicted.append(built)    # 并发下另一个线程先建好了，新造的这份没用上
    for dead in evicted:
        _quiet_close(dead)
    return ClientHandle(client, timeout)


def close_all() -> None:
    """关掉全部共享连接（测试收尾 / 进程退出）。"""
    with _LOCK:
        clients = list(_CLIENTS.values())
        _CLIENTS.clear()
    for client in clients:
        _quiet_close(client)


atexit.register(close_all)
