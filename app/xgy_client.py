# -*- coding: utf-8 -*-
"""仙宫云开放 API 客户端：只做请求、错误分类与敏感字段过滤。

令牌只进 Authorization 头，绝不进异常文案、返回值或日志。实例 / 账号
响应里凡键名含 password/token/secret/ssh/jupyter 的字段一律去掉再交
给上层——上层会把实例信息展示到界面、写进 job 状态，不能带凭据。
"""
from __future__ import annotations

from urllib.parse import quote

import httpx
from . import proxy_env

# 参考价（元/小时），实际计费以仙宫云控制台为准；顺序即默认抢卡优先级。
# hardcode-ok: 这份表就是平台型号目录的唯一来源（前端经 public() 读它），不是模型清单副本
GPU_MODELS = [
    {"id": "NVIDIA GeForce RTX 4090 D", "label": "RTX 4090 D 24G", "price": 1.99},
    {"id": "NVIDIA GeForce RTX 4090", "label": "RTX 4090 24G", "price": 2.59},
    {"id": "NVIDIA GeForce RTX 4090 D 48G", "label": "RTX 4090 D 48G", "price": 3.29},
]

_SENSITIVE = ("password", "token", "secret", "ssh", "jupyter")
_SHUTDOWN_PATHS = {
    "destroy": "/open/instance/shutdown_destroy",
    "release_gpu": "/open/instance/shutdown_release_gpu",
    "keep_gpu": "/open/instance/shutdown",
}


class XgyError(Exception):
    """仙宫云调用失败。kind 供上层分支，str 是能直接给用户看的中文。"""

    def __init__(self, kind: str, message: str):
        self.kind = kind
        super().__init__(message)


def container_url(instance_id: str, port: int) -> str:
    """容器内服务的公网地址：https://<实例id>-<端口>.container.x-gpu.com。"""
    iid = str(instance_id or "").strip()
    if not iid:
        raise ValueError("实例 id 不能为空")
    return f"https://{iid}-{int(port)}.container.x-gpu.com"


def _clean(value):
    """递归去掉敏感键；列表 / 嵌套 dict 一并处理，其余原样返回。"""
    if isinstance(value, dict):
        return {k: _clean(v) for k, v in value.items()
                if not any(word in str(k).lower() for word in _SENSITIVE)}
    if isinstance(value, list):
        return [_clean(item) for item in value]
    return value


def _rows(data) -> list[dict]:
    """列表型响应容错：data 本身是数组，或包在 list/items 等键里。"""
    if isinstance(data, list):
        rows = data
    elif isinstance(data, dict):
        rows = next((data[k] for k in ("list", "items", "instances", "images", "data")
                     if isinstance(data.get(k), list)), [])
    else:
        rows = []
    return [_clean(r) for r in rows if isinstance(r, dict)]


class XgyClient:
    """同步客户端（调用方放线程里跑，R7）。transport 供测试注入 MockTransport。"""

    def __init__(self, token: str, base: str = "https://api.xiangongyun.com",
                 transport=None, timeout: float = 30):
        self._token = str(token or "").strip()
        self._base = str(base or "").rstrip("/")
        self._transport = transport
        self._timeout = timeout

    # -- 底层 -------------------------------------------------------------
    def _classify(self, msg: str, status: int) -> XgyError:
        text = str(msg or "").strip()
        if self._token:
            text = text.replace(self._token, "***")
        low = text.lower()
        if "扩容" in text and "超过最大值" in text:
            # 有卡但扩容参数被拒：上层应去掉扩容立即重试同一型号，不要当无卡等。
            return XgyError("disk_expand", "扩容系统盘大小超过最大值，已去掉扩容重试")
        if "可用gpu不足" in low.replace(" ", "") or "gpu不足" in low.replace(" ", ""):
            return XgyError("no_gpu", "可用 GPU 不足，暂时抢不到卡")
        if status == 429 or "限流" in text or "过于频繁" in text or "too many" in low:
            return XgyError("rate_limit", "仙宫云接口限流（请求太频繁），已自动放慢抢卡频率")
        if status in (401, 403) or "令牌" in text or "认证" in text \
                or "未授权" in text or "unauthorized" in low or "token" in low:
            return XgyError("auth", "仙宫云访问令牌无效或已过期，请重新填写")
        if "余额" in text:
            return XgyError("balance", text or "仙宫云账户余额不足")
        if "未找到该镜像" in text:
            return XgyError(
                "image_missing",
                "仙宫云找不到这个镜像：核对镜像 ID，并确认镜像类型与镜像一致"
                "（private 私有 / public 公开 / community 社区）",
            )
        if status == 404 or "不存在" in text or "not found" in low:
            return XgyError("not_found", text or "仙宫云上找不到这个对象")
        return XgyError("api", f"仙宫云接口报错：{text}" if text
                        else f"仙宫云接口报错（HTTP {status}）")

    def _request(self, method: str, path: str, body: dict | None = None):
        if not self._token:
            raise XgyError("auth", "尚未配置仙宫云访问令牌")
        try:
            with httpx.Client(base_url=self._base, timeout=self._timeout,
                              transport=self._transport,
                              **({"trust_env": False} if self._transport else proxy_env.httpx_kwargs(self._base)),
                              headers={"Authorization": "Bearer " + self._token}) as client:
                res = client.request(method, path, json=body)
        except httpx.HTTPError as exc:
            # 异常原文可能带请求细节，只报类别不报原文，更不带令牌。
            raise XgyError("network", f"连不上仙宫云（{type(exc).__name__}），稍后重试") from exc
        try:
            payload = res.json()
        except ValueError:
            payload = None
        if not isinstance(payload, dict):
            raise self._classify("", res.status_code)
        if payload.get("success") is True or payload.get("code") == 200:
            if res.status_code >= 400:
                raise self._classify(str(payload.get("msg") or ""), res.status_code)
            return payload.get("data")
        raise self._classify(str(payload.get("msg") or payload.get("message") or ""),
                             res.status_code)

    # -- 账号 -------------------------------------------------------------
    def balance(self) -> float:
        data = self._request("GET", "/open/balance")
        if isinstance(data, (int, float)) and not isinstance(data, bool):
            return float(data)
        if isinstance(data, dict):
            for key in ("balance", "available_balance", "amount", "money",
                        "available", "cash", "credit"):
                value = data.get(key)
                if isinstance(value, (int, float)) and not isinstance(value, bool):
                    return float(value)
                if isinstance(value, str):
                    try:
                        return float(value)
                    except ValueError:
                        continue
        raise XgyError("api", "仙宫云余额响应看不懂，请到控制台核对余额")

    def whoami(self) -> dict:
        data = self._request("GET", "/open/whoami")
        return _clean(data) if isinstance(data, dict) else {}

    # -- 实例 -------------------------------------------------------------
    def instances(self) -> list[dict]:
        return _rows(self._request("GET", "/open/instances"))

    def instance(self, instance_id: str) -> dict | None:
        try:
            data = self._request("GET", f"/open/instance/{quote(str(instance_id), safe='')}")
        except XgyError as exc:
            if exc.kind == "not_found":
                return None
            raise
        if not isinstance(data, dict) or not data:
            return None
        return _clean(data)

    def deploy(self, body: dict) -> str:
        data = self._request("POST", "/open/instance/deploy", dict(body or {}))
        iid = ""
        if isinstance(data, dict):
            iid = str(data.get("id") or data.get("instance_id") or "").strip()
        elif isinstance(data, str):
            iid = data.strip()
        if not iid:
            raise XgyError("api", "仙宫云部署已受理但没返回实例 id，请到控制台核对")
        return iid

    def destroy(self, instance_id: str) -> None:
        self._request("POST", "/open/instance/destroy", {"id": str(instance_id)})

    def shutdown(self, instance_id: str, mode: str = "destroy") -> None:
        path = _SHUTDOWN_PATHS.get(str(mode or ""))
        if path is None:
            raise ValueError("关机方式只能是 destroy / release_gpu / keep_gpu")
        self._request("POST", path, {"id": str(instance_id)})

    def boot(self, instance_id: str) -> None:
        self._request("POST", "/open/instance/boot", {"id": str(instance_id)})

    # -- 镜像 -------------------------------------------------------------
    def images(self) -> list[dict]:
        return _rows(self._request("GET", "/open/images"))

    def image(self, image_id: str) -> dict | None:
        try:
            data = self._request("GET", f"/open/image/{quote(str(image_id), safe='')}")
        except XgyError as exc:
            if exc.kind in ("not_found", "image_missing"):
                return None
            raise
        if not isinstance(data, dict) or not data:
            return None
        return _clean(data)
