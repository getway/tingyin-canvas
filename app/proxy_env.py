# -*- coding: utf-8 -*-
"""出站请求的代理口径：回环直连，非回环尊重系统代理环境变量。

为什么要这一份：国内网络常见 ``HTTP_PROXY`` 指向本地代理软件。
``trust_env=True`` 时 httpx 会把 ``127.0.0.1:8188`` 的本机 ComfyUI 也送去
代理（实测 WinError 10061 / 连得上没数据）；反过来一律 ``trust_env=False``
又让「只能走代理出网」的机器上远端 ComfyUI 渠道全挂（2026-12-18 仙宫云
实机：本地画布连远端容器网关，必须走系统代理才通）。

口径只有一条：**目标是回环地址就绕代理，其余交给环境变量**
（``HTTP_PROXY`` / ``HTTPS_PROXY`` / ``ALL_PROXY`` / ``NO_PROXY``）。
环境变量由本模块自己解析、显式传给 httpx（``httpx_kwargs``），不走
``trust_env=True``：httpx 解析 ``NO_PROXY`` 里 ``[::1]`` 这类条目会抛
``InvalidURL``，client 都建不出来（2026-12-18 实测），远端渠道会从
「直连不通」变成「连构造都崩」。手写 WebSocket 的 CONNECT 路径用
``proxy_for`` 按同一口径解析。局域网地址不特判——要直连就写进
``NO_PROXY``，那是系统层面的表态，不在这里另造一套。
"""
from __future__ import annotations

import ipaddress
import os
import urllib.parse
from typing import Mapping, Optional


def is_loopback_host(host: str) -> bool:
    """主机名/IP 是否回环：localhost、*.localhost、127.0.0.0/8、::1。

    ``0.0.0.0`` / ``::`` 是「本机所有网卡」的写法，配成执行端地址时指的就是
    本机，同样绕代理（与 openai_http / model_protocol 既有口径一致）。
    """
    name = str(host or "").strip().lower().strip("[]").rstrip(".")
    if not name:
        return False
    if name == "localhost" or name.endswith(".localhost"):
        return True
    if name.startswith("127.") and all(c.isdigit() or c == "." for c in name):
        return True                      # 127.1 这类简写 ipaddress 不认
    try:
        ip = ipaddress.ip_address(name)
    except ValueError:
        return False
    return bool(ip.is_loopback or ip.is_unspecified)


def _host_of(url: str) -> str:
    try:
        return (urllib.parse.urlsplit(str(url or "")).hostname or "").lower()
    except ValueError:
        return ""


def trust_env_for(url: str) -> bool:
    """这个目标该不该走系统代理：回环 False（直连），其余 True。"""
    return not is_loopback_host(_host_of(url))


def httpx_kwargs(url: str, environ: Optional[Mapping] = None) -> dict:
    """给 ``httpx.Client(**...)`` 的代理参数：永远关 trust_env，代理显式给。

    回环 / 命中 NO_PROXY / 没配代理 → ``proxy=None`` 直连；非回环且配了
    代理 → 把解析出的代理地址（含认证）原样传过去。
    """
    proxy = proxy_for(url, environ)
    out = {"trust_env": False,
           "proxy": urllib.parse.urlunsplit(proxy) if proxy else None}
    # 企业/沙箱代理做 TLS 拦截时 CA 在 SSL_CERT_FILE 里，httpx 默认只认
    # certifi 不读这个变量，会报自签证书链；显式把 CA 包传进去。
    env = os.environ if environ is None else environ
    ca = str(env.get("SSL_CERT_FILE") or "").strip()
    if ca and os.path.isfile(ca):
        out["verify"] = ca
    return out


def _no_proxy_match(host: str, port: Optional[int], environ: Mapping) -> bool:
    raw = ""
    for key in ("no_proxy", "NO_PROXY"):
        if environ.get(key):
            raw = str(environ[key])
            break
    for entry in raw.split(","):
        item = entry.strip().lower()
        if not item:
            continue
        if item == "*":
            return True
        # 条目可带端口（host:port / [::1]:port），带了就必须端口也对上
        name, sep, tail = item.rpartition(":")
        if sep and tail.isdigit() and not item.startswith("["):
            if host == name.lstrip(".") and port == int(tail):
                return True
            continue
        item = item.lstrip(".")
        if host == item or host.endswith("." + item):
            return True
    return False


def proxy_for(url: str, environ: Optional[Mapping] = None) -> Optional[urllib.parse.SplitResult]:
    """给手写 socket 的路径（WebSocket）解析该走的 HTTP 代理。

    返回 ``None`` = 直连（回环 / 命中 NO_PROXY / 没配代理 / 只配了 socks
    ——本机手写客户端不支持 socks，与 httpx 未装 socksio 时的口径一致，
    宁可直连试一把，也不假装走通了）。代理地址本身可能是
    ``http://user:pass@host:port``，调用方负责拼 Proxy-Authorization。
    """
    env = os.environ if environ is None else environ
    parts = urllib.parse.urlsplit(str(url or ""))
    host = (parts.hostname or "").lower()
    if not host or is_loopback_host(host):
        return None
    try:
        port = parts.port
    except ValueError:
        port = None
    if _no_proxy_match(host, port, env):
        return None
    scheme = (parts.scheme or "").lower()
    keys = []
    if scheme in ("https", "wss"):
        keys += ["https_proxy", "HTTPS_PROXY"]
    elif scheme in ("http", "ws"):
        keys += ["http_proxy", "HTTP_PROXY"]
    keys += ["all_proxy", "ALL_PROXY"]
    for key in keys:
        raw = str(env.get(key) or "").strip()
        if not raw:
            continue
        if "://" not in raw:
            raw = "http://" + raw
        proxy = urllib.parse.urlsplit(raw)
        if proxy.scheme.lower() in ("http", "https") and proxy.hostname:
            return proxy
        return None            # 配了但用不了（socks 等）：直连，不猜
    return None
