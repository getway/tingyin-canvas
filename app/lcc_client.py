# -*- coding: utf-8 -*-
"""LightCC 光算云开放 API 客户端（官方 API 文档）。

Base URL https://api.lightcc.cloud，所有请求带 X-Api-Key，统一响应
``{code, msg, data}``；创建应用成功时 ``msg`` 直接是新应用 ID（无 data），
这一处特例由 create() 单独处理。密钥只进请求头，绝不进异常文案、返回值
或日志；实例响应里键名含凭据字样的字段递归剔除。
"""
from __future__ import annotations

from urllib.parse import quote

import httpx
from . import proxy_env

# 参考目录（型号与显存取自官方 openAvailableGpuConfig 示例；价格以接口实时返回为准）。
# hardcode-ok: 这份表就是 LightCC 型号目录的唯一来源（前端经 public() 读它），不是模型清单副本
GPU_MODELS = [
    {"id": "4090", "label": "RTX 4090 24G", "price": 1.79, "memory": "24G"},
    {"id": "3090", "label": "RTX 3090 24G", "price": 1.20, "memory": "24G"},
    {"id": "A100", "label": "A100 40G", "price": 6.00, "memory": "40G"},
]

_SENSITIVE = ("password", "token", "secret", "apikey", "ssh", "jupyter", "privatekey")


class LccError(Exception):
    """LightCC 调用失败。kind 供上层分支，str 是能直接给用户看的中文。"""

    def __init__(self, kind: str, message: str):
        self.kind = kind
        super().__init__(message)


def _clean(value):
    """递归剔除敏感键，列表 / 嵌套 dict 一并处理。"""
    if isinstance(value, dict):
        return {k: _clean(v) for k, v in value.items()
                if not any(word in str(k).lower() for word in _SENSITIVE)}
    if isinstance(value, list):
        return [_clean(item) for item in value]
    return value


def _rows(data) -> list[dict]:
    if isinstance(data, list):
        rows = data
    elif isinstance(data, dict):
        rows = next((data[k] for k in ("list", "items", "data")
                     if isinstance(data.get(k), list)), [])
    else:
        rows = []
    return [_clean(r) for r in rows if isinstance(r, dict)]


def _stop_time(ts: float) -> str:
    """本地时间戳 → 平台要求的 yyyy-MM-dd HH:mm:ss。"""
    import time
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(ts))


def app_link_url(app_link: str, port: int = 0) -> str:
    """由应用详情 appLink 推导端口访问地址。

    官方详情示例形如 ``https://<token>:online.lightcc.cloud``，端口转发
    按 ``https://<token>:<port>.online.lightcc.cloud`` 拼接；若平台返回的是
    带独立子域的转发地址（swiftlink 等），直接返回 appLink 本身，不做猜测。
    """
    link = str(app_link or "").strip()
    if not link:
        return ""
    low = link.lower()
    if ":online.lightcc.cloud" in low and port:
        head = link[:low.index(":online.lightcc.cloud")]
        return f"{head}:{int(port)}.online.lightcc.cloud"
    return link


def link_url(data: dict | None) -> str:
    """applicationLinks 的 {domainName, dynamicUrl} → 完整访问链接。"""
    if not isinstance(data, dict):
        return ""
    dynamic = str(data.get("dynamicUrl") or "").strip()
    domain = str(data.get("domainName") or "").strip()
    if not dynamic or not domain:
        return ""
    return f"{dynamic}.{domain}"


class LccClient:
    """同步客户端（调用方放线程里跑）；transport 供测试注入 MockTransport。"""

    def __init__(self, api_key: str, base: str = "https://api.lightcc.cloud",
                 transport=None, timeout: float = 30):
        self._key = str(api_key or "").strip()
        self._base = str(base or "").rstrip("/")
        self._transport = transport
        self._timeout = timeout

    # -- 底层 -------------------------------------------------------------
    def _classify(self, msg: str, status: int) -> LccError:
        text = str(msg or "").strip()
        if self._key:
            text = text.replace(self._key, "***")
        low = text.lower().replace(" ", "")
        if "余额不足" in text or "欠费" in text or "账户余额" in text or status == 402:
            return LccError("balance", text or "LightCC 账户余额不足")
        if any(w in low for w in ("无货", "售罄", "库存不足", "没有可用", "gpu不足", "资源不足", "缺货")):
            return LccError("no_gpu", "可用 GPU 不足，暂时抢不到卡")
        if status == 429 or any(w in low for w in ("限流", "过于频繁", "toomany")):
            return LccError("rate_limit", "LightCC 接口限流（请求太频繁），已自动放慢抢卡频率")
        if status in (401, 403) or any(w in low for w in ("认证失败", "密钥", "权限不足", "unauthorized")):
            return LccError("auth", "LightCC API 密钥无效或未开通，请重新填写")
        if status == 404 or "不存在" in text or "notfound" in low:
            return LccError("not_found", text or "LightCC 上找不到这个对象")
        return LccError("api", f"LightCC 接口报错：{text}" if text
                        else f"LightCC 接口报错（HTTP {status}）")

    def _request(self, method: str, path: str, body=None, params: dict | None = None,
                 raw: bool = False):
        if not self._key:
            raise LccError("auth", "尚未配置 LightCC API 密钥")
        kw = {"headers": {"X-Api-Key": self._key, "Content-Type": "application/json"}}
        if self._transport:
            kw["transport"] = self._transport
            kw["trust_env"] = False
        else:
            kw.update(proxy_env.httpx_kwargs(self._base))
        try:
            with httpx.Client(base_url=self._base, timeout=self._timeout, **kw) as client:
                res = client.request(method, path,
                                     content=body if raw else None,
                                     json=None if raw else body,
                                     params=params)
        except httpx.HTTPError as exc:
            raise LccError("network", f"连不上 LightCC（{type(exc).__name__}），稍后重试") from exc
        try:
            payload = res.json()
        except ValueError:
            payload = None
        if not isinstance(payload, dict):
            raise self._classify("", res.status_code)
        code = payload.get("code")
        msg = str(payload.get("msg") or "")
        if code == 200 and res.status_code < 400:
            return payload.get("data"), msg
        raise self._classify(msg or str(payload.get("message") or ""),
                             res.status_code or int(code or 500))

    # -- 账户 -------------------------------------------------------------
    def balance(self) -> float:
        data, _ = self._request("GET", "/recharge/order-info/openSelectBalance")
        if isinstance(data, dict):
            for key in ("balance", "voucher", "hashrateBalance"):
                value = data.get(key)
                if isinstance(value, (int, float)) and not isinstance(value, bool):
                    return float(value)
        raise LccError("api", "LightCC 余额响应看不懂，请到控制台核对余额")

    def balance_detail(self) -> dict:
        data, _ = self._request("GET", "/recharge/order-info/openSelectBalance")
        return _clean(data) if isinstance(data, dict) else {}

    # -- 应用 -------------------------------------------------------------
    def instances(self) -> list[dict]:
        data, _ = self._request("GET", "/equipment/deviceServer/openApplication")
        return _rows(data)

    def instance(self, a_id: str) -> dict | None:
        try:
            data, _ = self._request(
                "GET", "/equipment/deviceServer/openApplicationDetails/" + quote(str(a_id), safe=""))
        except LccError as exc:
            if exc.kind == "not_found":
                return None
            raise
        return _clean(data) if isinstance(data, dict) and data else None

    def create(self, body: dict) -> str:
        """创建应用；成功时新 aId 在 msg 字段，data 为空。"""
        _, msg = self._request("POST", "/equipment/deviceServer/openCreateApplication", dict(body or {}))
        a_id = str(msg or "").strip()
        if not a_id or a_id == "操作成功":
            raise LccError("api", "LightCC 创建已受理但没返回应用 ID，请到控制台核对")
        return a_id

    def restart(self, a_id: str) -> None:
        self._request("POST", "/equipment/deviceServer/openRestartApplication/" + quote(str(a_id), safe=""))

    def stop(self, a_id: str) -> None:
        self._request("POST", "/equipment/deviceServer/openStopApplication/" + quote(str(a_id), safe=""))

    def destroy(self, a_id: str) -> None:
        self._request("POST", "/equipment/deviceServer/openDestructionApplication/" + quote(str(a_id), safe=""))

    # -- 定时停止 / 链接 / 状态 ---------------------------------------------
    def set_timed_stop(self, a_id: str, stop_time: str) -> None:
        self._request("GET", "/equipment/deviceServer/openTimedStopApplication/" + quote(str(a_id), safe=""),
                      params={"stopTime": stop_time})

    def view_timed_stop(self, a_id: str) -> str:
        _, msg = self._request("GET", "/equipment/deviceServer/viewTimedStopApplication/" + quote(str(a_id), safe=""))
        return str(msg or "").strip()

    def cancel_timed_stop(self, a_id: str) -> None:
        self._request("GET", "/equipment/deviceServer/cancelTimedStopApplication/" + quote(str(a_id), safe=""))

    def app_link(self, link_type: int, a_id: str) -> str:
        data, _ = self._request(
            "POST", f"/equipment/deviceServer/applicationLinks/{int(link_type)}/" + quote(str(a_id), safe=""))
        return link_url(data)

    def check_status(self, url: str) -> bool:
        data, _ = self._request("POST", "/equipment/deviceServer/checkApplicationStatus",
                                str(url or ""), raw=True)
        return bool(data)

    # -- 镜像与 GPU ---------------------------------------------------------
    def images(self) -> list[dict]:
        data, _ = self._request("GET", "/system/applicationImage/openListByUser")
        return _rows(data)

    def available_gpus(self, image_id) -> list[dict]:
        data, _ = self._request("GET", "/equipment/deviceServer/openAvailableGpuConfig",
                                params={"imageId": str(image_id)})
        return _rows(data)

    def gpu_price(self, gpu_model: str, gpu_count: int = 1, video_memory: str = "24G") -> dict:
        data, _ = self._request("GET", "/recharge/charge/getGpuPrice", params={
            "gpuModel": str(gpu_model), "gpuCount": str(gpu_count),
            "billingMode": "0", "cycle": "0", "videoMemory": str(video_memory),
        })
        return _clean(data) if isinstance(data, dict) else {}
