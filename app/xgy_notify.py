# -*- coding: utf-8 -*-
"""仙宫云事件通知：邮箱 / 飞书 / QQ(OneBot v11) / 通用 webhook 四渠道。

单渠道失败不抛、不拖累其它渠道，结果逐条记录。标题与正文发送前先脱敏：
已知的密钥明文（访问令牌与各渠道 secret）一律替换成 ***，通知里永远
不出现令牌。sender 可注入（测试 / 上层替换发送实现）。
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import smtplib
import socket
import ssl
import time
from email.message import EmailMessage

import httpx

from . import proxy_env, secrets_store, xgy_store

EVENTS = {
    "grab_started": "仙宫云抢卡已开始",
    "grab_deploying": "仙宫云正在部署实例",
    "deployed": "仙宫云实例已就绪",
    "grab_failed": "仙宫云抢卡失败",
    "balance_low": "仙宫云余额不足提醒",
    "destroy_remind": "仙宫云实例即将销毁",
    "destroyed": "仙宫云实例已销毁",
    "error": "仙宫云出错",
}

_CHANNELS = ("email", "feishu", "qq", "webhook")
_SECRET_NAMES = ("token", "api_key", "smtp_pass", "feishu_secret",
                 "onebot_token", "webhook_secret")
_TIMEOUT = 10


# -- 脱敏 -------------------------------------------------------------------
def _known_secrets(config: dict | None, store=None) -> list[str]:
    store = store or xgy_store
    values = [store.secret_value(name) for name in _SECRET_NAMES]
    notify = _notify_of(config, store)
    for sub in notify.values():
        if isinstance(sub, dict) and sub.get("secret_ref"):
            values.append(secrets_store.read(str(sub["secret_ref"])))
    return sorted({v for v in values if v and len(v) >= 4}, key=len, reverse=True)


def _redact(text: str, secrets: list[str]) -> str:
    out = str(text or "")
    for value in secrets:
        out = out.replace(value, "***")
    return out


def _notify_of(config: dict | None, store=None) -> dict:
    """config 可以是整份 store 配置，也可以直接是 notify 那一层。"""
    if isinstance(config, dict):
        if isinstance(config.get("notify"), dict):
            return config["notify"]
        if any(name in config for name in _CHANNELS):
            return config
        if isinstance(config.get("config"), dict):  # public() 形状
            return _notify_of(config["config"], store)
    return (store or xgy_store).load()["notify"]


def _secret_for(channel: str, cfg: dict, store=None) -> str:
    ref = str(cfg.get("secret_ref") or "")
    if ref:
        value = secrets_store.read(ref)
        if value:
            return value
    name = {"email": "smtp_pass", "feishu": "feishu_secret",
            "qq": "onebot_token", "webhook": "webhook_secret"}[channel]
    return (store or xgy_store).secret_value(name)


# -- 默认发送实现 -------------------------------------------------------------
def _post_json(url: str, payload: dict, headers: dict | None = None,
               raw: bytes | None = None) -> dict:
    body = raw if raw is not None else json.dumps(
        payload, ensure_ascii=False).encode("utf-8")
    head = {"Content-Type": "application/json", **(headers or {})}
    with httpx.Client(timeout=_TIMEOUT, **proxy_env.httpx_kwargs(url)) as client:
        res = client.post(url, content=body, headers=head)
    if res.status_code >= 400:
        raise RuntimeError(f"HTTP {res.status_code}")
    try:
        data = res.json()
    except ValueError:
        return {}
    return data if isinstance(data, dict) else {}


def _send_email(cfg: dict, title: str, body: str, store=None) -> None:
    host = str(cfg.get("host") or "").strip()
    sender = str(cfg.get("from") or cfg.get("username") or "").strip()
    targets = [t.strip() for t in str(cfg.get("to") or "").replace(";", ",").split(",")
               if t.strip()]
    if not host or not sender or not targets:
        raise ValueError("邮箱通知没配全（SMTP 服务器 / 发件人 / 收件人）")
    msg = EmailMessage()
    msg["Subject"] = title
    msg["From"] = sender
    msg["To"] = ", ".join(targets)
    msg.set_content(body)
    port = int(cfg.get("port") or 465)
    factory = smtplib.SMTP_SSL if cfg.get("ssl", True) else smtplib.SMTP
    with factory(host, port, timeout=_TIMEOUT) as smtp:
        if not cfg.get("ssl", True):
            smtp.starttls()
        username = str(cfg.get("username") or "").strip()
        if username:
            smtp.login(username, _secret_for("email", cfg, store))
        smtp.send_message(msg)


def _feishu_sign(secret: str, timestamp: int) -> str:
    key = f"{timestamp}\n{secret}".encode("utf-8")
    digest = hmac.new(key, b"", hashlib.sha256).digest()
    return base64.b64encode(digest).decode("ascii")


def _send_feishu(cfg: dict, title: str, body: str, store=None) -> None:
    url = str(cfg.get("webhook") or "").strip()
    if not url:
        raise ValueError("飞书通知没填 webhook 地址")
    payload: dict = {"msg_type": "text",
                     "content": {"text": f"{title}\n{body}" if body else title}}
    secret = _secret_for("feishu", cfg, store)
    if secret:
        ts = int(time.time())
        payload["timestamp"] = str(ts)
        payload["sign"] = _feishu_sign(secret, ts)
    data = _post_json(url, payload)
    code = data.get("code", data.get("StatusCode", 0))
    if code not in (0, None):
        raise RuntimeError(f"飞书返回错误码 {code}")


def _send_qq(cfg: dict, title: str, body: str, store=None) -> None:
    base = str(cfg.get("onebot_url") or "").strip().rstrip("/")
    if not base:
        raise ValueError("QQ 通知没填 OneBot 地址")
    text = f"{title}\n{body}" if body else title
    group_id = str(cfg.get("group_id") or "").strip()
    user_id = str(cfg.get("user_id") or "").strip()
    if group_id:
        if not group_id.isdigit():
            raise ValueError("QQ 群号要填纯数字")
        url, payload = f"{base}/send_group_msg", {"group_id": int(group_id),
                                                  "message": text}
    elif user_id:
        if not user_id.isdigit():
            raise ValueError("接收 QQ 号要填纯数字")
        url, payload = f"{base}/send_private_msg", {"user_id": int(user_id),
                                                    "message": text}
    else:
        raise ValueError("QQ 通知没填 QQ 号或群号")
    token = _secret_for("qq", cfg, store)
    headers = {"Authorization": "Bearer " + token} if token else None
    data = _post_json(url, payload, headers)
    if data.get("retcode") not in (0, None) or data.get("status") == "failed":
        raise RuntimeError(f"OneBot 返回错误码 {data.get('retcode')}")


def _send_webhook(cfg: dict, event: str, title: str, body: str, store=None) -> None:
    url = str(cfg.get("url") or "").strip()
    if not url:
        raise ValueError("webhook 通知没填地址")
    payload = {"event": event, "title": title, "body": body,
               "ts": int(time.time())}
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8")
    secret = _secret_for("webhook", cfg, store)
    headers = None
    if secret:
        sign = hmac.new(secret.encode("utf-8"), raw, hashlib.sha256).hexdigest()
        headers = {"X-Signature": sign}
    _post_json(url, payload, headers, raw=raw)


def _send_default(channel: str, cfg: dict, event: str, title: str, body: str,
                  store=None) -> None:
    if channel == "email":
        _send_email(cfg, title, body, store)
    elif channel == "feishu":
        _send_feishu(cfg, title, body, store)
    elif channel == "qq":
        _send_qq(cfg, title, body, store)
    else:
        _send_webhook(cfg, event, title, body, store)


# -- 对外 -------------------------------------------------------------------
def dispatch(event: str, title: str, body: str, config: dict | None = None,
             sender=None, store=None, default_title: str = "仙宫云通知") -> list[dict]:
    """按配置里启用的渠道逐个发送；单渠道失败只记录，不抛、不影响其它。"""
    notify = _notify_of(config, store)
    secrets = _known_secrets(config, store)
    safe_title = _redact(title or EVENTS.get(event, default_title), secrets)
    safe_body = _redact(body or "", secrets)
    results: list[dict] = []
    for channel in _CHANNELS:
        cfg = notify.get(channel)
        if not isinstance(cfg, dict) or not cfg.get("enabled"):
            continue
        results.append(_deliver(channel, cfg, event, safe_title, safe_body,
                                sender, secrets, store))
    return results


def _human_error(exc: Exception) -> str:
    """把底层异常翻成人话中文：英文 Errno 原文对用户没有行动价值（QA 2026-12-18）。
    我们自己抛的中文 ValueError / RuntimeError 原样保留。"""
    text = str(exc or "")
    if isinstance(exc, smtplib.SMTPAuthenticationError):
        return "邮箱登录被拒：检查账号和 SMTP 授权码（多数邮箱要用授权码，不是登录密码）"
    if isinstance(exc, smtplib.SMTPException):
        return "邮件服务器返回错误：检查 SMTP 服务器、端口和 SSL 开关是否匹配"
    if isinstance(exc, ssl.SSLError):
        return "SSL 握手失败：检查端口与 SSL 开关是否匹配（465 通常开 SSL，587 通常不开）"
    if isinstance(exc, (TimeoutError, socket.timeout)) or \
            type(exc).__name__ in ("TimeoutException", "ConnectTimeout",
                                   "ReadTimeout", "WriteTimeout", "PoolTimeout"):
        return "连接超时：对方没在 10 秒内响应，检查网络和对方服务状态后重试"
    if isinstance(exc, socket.gaierror) or "Name or service not known" in text \
            or "getaddrinfo failed" in text or "NameResolution" in text:
        return "解析不了服务器地址：检查域名拼写和本机网络 / DNS"
    if isinstance(exc, ConnectionRefusedError) or "Errno 111" in text \
            or "Connection refused" in text:
        return "连不上对方服务器（连接被拒绝）：检查地址和端口，确认对方服务正在运行"
    if isinstance(exc, ConnectionResetError) or "Errno 104" in text:
        return "连接被对方断开：检查对方服务状态后重试"
    http = re.search(r"HTTP (\d{3})", text)
    if http:
        return (f"对方服务器返回 HTTP {http.group(1)}："
                "检查地址是否正确、对方服务是否正常")
    if re.search(r"[\u4e00-\u9fff]", text):
        return text
    if isinstance(exc, OSError) or type(exc).__name__ in (
            "ConnectError", "NetworkError", "RemoteProtocolError"):
        return "连不上对方服务器：检查地址、端口与本机网络"
    return "发送失败：请检查该渠道的配置与网络后重试"


def _deliver(channel: str, cfg: dict, event: str, title: str, body: str,
             sender, secrets: list[str], store=None) -> dict:
    try:
        if sender is not None:
            detail = sender(channel, dict(cfg), title, body)
        else:
            _send_default(channel, cfg, event, title, body, store)
            detail = None
        return {"channel": channel, "ok": True,
                "detail": _redact(str(detail), secrets)[:200] if detail else "已发送"}
    except Exception as exc:  # noqa: BLE001 - 单渠道失败不拖累其它渠道
        detail = _redact(_human_error(exc), secrets)[:200]
        return {"channel": channel, "ok": False, "detail": detail}


def test_channel(channel: str, config: dict | None = None, sender=None,
                 store=None, test_title: str = "仙宫云通知测试") -> dict:
    """给单个渠道发一条测试消息。未启用不发：先打开「启用」并保存再测，
    免得测通了却因为没启用、真事件一条都收不到（QA 2026-12-18）。"""
    if channel not in _CHANNELS:
        return {"channel": str(channel), "ok": False,
                "detail": f"未知通知渠道：{channel}"}
    notify = _notify_of(config, store)
    cfg = notify.get(channel) if isinstance(notify.get(channel), dict) else {}
    if not cfg.get("enabled"):
        return {"channel": channel, "ok": False,
                "detail": "该渠道还没启用：先打开卡片右上角的「启用」开关并保存，"
                          "再发测试消息（没启用时真事件也不会发到这个渠道）"}
    secrets = _known_secrets(config, store)
    return _deliver(channel, cfg, "test", test_title,
                    "这是一条测试通知，收到说明该渠道配置可用。", sender, secrets, store)
