# -*- coding: utf-8 -*-
"""LightCC 配置与任务状态：`data/lightcc.json`，原子写。

API 密钥与各通知密钥只进 `secrets_store`，json 里只存 secret_ref 引用名；
`public()` 给前端的那份连引用名都不带，只回 has_api_key / api_key_hint。
"""
from __future__ import annotations

import copy
import json
import os
import re
import tempfile
from pathlib import Path

from . import config, diag, secrets_store
from .lcc_client import GPU_MODELS

_GPU_IDS = [m["id"] for m in GPU_MODELS]

DEFAULTS: dict = {
    "api_key_ref": "lcc_api_key",
    # 官方 ComfyUI 镜像（见平台 API 文档镜像详情示例：id=6,
    # fileDirectory=official/xingshuai-comfyui:v6），可由用户改成自己的镜像。
    "image_id": 6,
    "image_name": "official/xingshuai-comfyui:v6",
    "gpu_priority": list(_GPU_IDS[:2]),
    "gpu_count": 1,
    "billing_method": "0",
    "cycle": "0",
    "video_memory": "24G",
    # 平台不同镜像的端口转发子域不固定；留空时优先用详情 appLink，
    # 也可粘贴浏览器里「端口转发」复制的 ComfyUI / 画布地址。
    "comfy_url_override": "",
    "canvas_url_override": "",
    "comfy_port": 8188,
    "canvas_port": 3200,
    "auto_switch_channel": True,
    "max_wait_hours": 24,
    "grab_interval_seconds": 20,
    "budget_cny": 0,
    "balance_warn_cny": 5,
    "balance_privacy": True,
    "auto_destroy_hours": 0,
    "destroy_at": 0,
    "idle_destroy_minutes": 0,
    "remind_before_minutes": 15,
    "upstream_timed_stop": True,  # 排期时同步调用 LightCC 定时停止接口
    "notify": {
        "email": {"enabled": False, "host": "", "port": 465, "ssl": True,
                  "username": "", "from": "", "to": "",
                  "secret_ref": "lcc_smtp_pass"},
        "feishu": {"enabled": False, "webhook": "",
                   "secret_ref": "lcc_feishu_secret"},
        "qq": {"enabled": False, "onebot_url": "", "user_id": "",
               "group_id": "", "secret_ref": "lcc_onebot_token"},
        "webhook": {"enabled": False, "url": "",
                    "secret_ref": "lcc_webhook_secret"},
    },
    "job": None,
    "notify_log": [],
}

_SECRET_NAMES = {
    "api_key": (None, "lcc_api_key"),
    "smtp_pass": ("email", "lcc_smtp_pass"),
    "feishu_secret": ("feishu", "lcc_feishu_secret"),
    "onebot_token": ("qq", "lcc_onebot_token"),
    "webhook_secret": ("webhook", "lcc_webhook_secret"),
}
_SECRET_WORDS = ("password", "passwd", "secret", "token", "apikey", "key")
_BOOL_KEYS = ("auto_switch_channel", "balance_privacy", "upstream_timed_stop")
_BOOL_LABELS = {"auto_switch_channel": "自动切换默认渠道",
                "balance_privacy": "余额保密", "upstream_timed_stop": "同步平台定时停止",
                "enabled": "启用开关", "ssl": "SSL 开关"}
_INT_RANGES = {
    "image_id": (1, 1 << 31, "镜像 ID"), "gpu_count": (1, 8, "GPU 数量"),
    "comfy_port": (1, 65535, "ComfyUI 端口"), "canvas_port": (1, 65535, "画布端口"),
    "grab_interval_seconds": (5, 3600, "抢卡间隔秒数"),
    "idle_destroy_minutes": (0, 100000, "闲置销毁分钟数"),
    "remind_before_minutes": (0, 100000, "提前提醒分钟数"),
}
_NUM_RANGES = {
    "max_wait_hours": (0, 24 * 30, "最长等待小时数"),
    "budget_cny": (0, 1000000, "预算（元）"),
    "balance_warn_cny": (0, 1000000, "余额提醒线（元）"),
    "auto_destroy_hours": (0, 24 * 30, "自动销毁小时数"),
    "destroy_at": (0, 4102444800, "定时销毁时间"),
}
_STR_KEYS = {"image_name": "镜像标签", "billing_method": "计费方式",
             "cycle": "周期", "video_memory": "显存",
             "comfy_url_override": "ComfyUI 地址", "canvas_url_override": "画布地址"}


def path() -> Path:
    return config.DATA_DIR / "lightcc.json"


def _atomic(data: dict) -> None:
    target = path()
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(target.parent), suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)
        os.replace(tmp, target)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


# -- 校验 / 归一 ------------------------------------------------------------
def _check_bool(key: str, value) -> bool:
    if not isinstance(value, bool):
        raise ValueError(f"{_BOOL_LABELS.get(key, '开关')}必须是开或关")
    return value


def _check_int(key: str, value, lo: int, hi: int, label: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not lo <= value <= hi:
        raise ValueError(f"{label}必须是 {lo}~{hi} 的整数")
    return value


def _check_num(key: str, value, lo: float, hi: float, label: str):
    if isinstance(value, bool) or not isinstance(value, (int, float)) \
            or not lo <= float(value) <= hi:
        raise ValueError(f"{label}必须是 {lo}~{hi} 的数字")
    return value


def _check_str(key: str, value, label: str, limit: int = 500) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{label}必须是文字")
    text = value.strip()[:limit]
    if key.endswith("_override") and text and not text.startswith(("http://", "https://")):
        raise ValueError(f"{label}必须是 http(s) 地址")
    return text


_GPU_ID_RX = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 .+\-]{0,29}$")


def _check_gpu_priority(value) -> list[str]:
    """型号可来自官方静态目录，也可来自 /openAvailableGpuConfig 的实时返回。"""
    if not isinstance(value, list) or not value:
        raise ValueError("GPU 优先级至少选一个型号")
    out: list[str] = []
    for item in value:
        text = str(item or "").strip()
        if not _GPU_ID_RX.match(text):
            raise ValueError(f"不支持的 GPU 型号：{item}")
        if text not in out:
            out.append(text)
    return out[:12]


def _check_notify(channel: str, patch: dict, base: dict) -> dict:
    out = dict(base)
    for key, value in patch.items():
        if key == "secret_ref" or any(w in key.lower() for w in _SECRET_WORDS):
            continue
        if key not in base:
            raise ValueError(f"通知渠道 {channel} 没有配置项 {key}")
        if key in ("enabled", "ssl"):
            out[key] = _check_bool(key, value)
        elif key == "port":
            out[key] = _check_int(key, value, 1, 65535, "SMTP 端口")
        elif key in ("user_id", "group_id") and isinstance(value, int) \
                and not isinstance(value, bool):
            out[key] = str(value)
        else:
            out[key] = _check_str(key, value, "通知配置")
        if key in ("webhook", "onebot_url", "url") and out[key] \
                and not out[key].startswith(("http://", "https://")):
            raise ValueError("通知地址必须是 http(s) 地址")
    return out


def _merge_key(key: str, value, current, strict: bool = False):
    if key == "api_key_ref":
        return current
    if key in _BOOL_KEYS:
        return _check_bool(key, value)
    if key in _INT_RANGES:
        return _check_int(key, value, *_INT_RANGES[key])
    if key in _NUM_RANGES:
        return _check_num(key, value, *_NUM_RANGES[key])
    if key in _STR_KEYS:
        return _check_str(key, value, _STR_KEYS[key], 300)
    if key == "gpu_priority":
        return _check_gpu_priority(value)
    if key == "notify_log":
        if strict:
            raise ValueError("通知记录由服务端维护，不能从配置接口改")
        if not isinstance(value, list):
            raise ValueError("notify_log 必须是数组")
        return [copy.deepcopy(r) for r in value if isinstance(r, dict)][-50:]
    if key == "job":
        if value is not None and not isinstance(value, dict):
            raise ValueError("job 必须是对象或 null")
        return copy.deepcopy(value)
    if key == "notify":
        if not isinstance(value, dict):
            raise ValueError("notify 必须是对象")
        out = copy.deepcopy(current)
        for channel, sub in value.items():
            if channel not in DEFAULTS["notify"]:
                raise ValueError(f"未知通知渠道：{channel}")
            if not isinstance(sub, dict):
                raise ValueError(f"通知渠道 {channel} 的配置必须是对象")
            out[channel] = _check_notify(channel, sub, out[channel])
        return out
    return copy.deepcopy(value)


def _merge(base: dict, patch: dict, strict: bool) -> dict:
    out = copy.deepcopy(base)
    for key, value in patch.items():
        if key not in DEFAULTS:
            if strict:
                raise ValueError(f"未知配置项：{key}")
            continue
        try:
            out[key] = _merge_key(key, value, out[key], strict)
        except ValueError:
            if strict:
                raise
            continue
    return out


# -- 存取 -------------------------------------------------------------------
def load() -> dict:
    raw: dict = {}
    try:
        if path().is_file():
            parsed = json.loads(path().read_text(encoding="utf-8"))
            if isinstance(parsed, dict):
                raw = parsed
    except (OSError, ValueError, UnicodeDecodeError) as exc:
        diag.note("lcc_store.load", exc)
    return _merge(copy.deepcopy(DEFAULTS), raw, strict=False)


def save(data: dict) -> dict:
    if not isinstance(data, dict):
        raise ValueError("配置必须是对象")
    merged = _merge(load(), data, strict=False)
    _atomic(merged)
    return copy.deepcopy(merged)


def update_config(patch: dict) -> dict:
    if not isinstance(patch, dict):
        raise ValueError("配置必须是对象")
    merged = _merge(load(), patch, strict=True)
    _atomic(merged)
    return copy.deepcopy(merged)


# -- 密钥 -------------------------------------------------------------------
def _ref_of(name: str, cfg: dict | None = None) -> str:
    channel, fallback = _SECRET_NAMES[name]
    cfg = cfg if cfg is not None else load()
    if channel is None:
        return str(cfg.get("api_key_ref") or fallback)
    sub = (cfg.get("notify") or {}).get(channel) or {}
    return str(sub.get("secret_ref") or fallback)


def set_secret(name: str, value: str) -> bool:
    if name not in _SECRET_NAMES:
        raise ValueError(f"未知密钥：{name}（可选 {' / '.join(_SECRET_NAMES)}）")
    ref = _ref_of(name)
    text = str(value or "").strip()
    if not text:
        secrets_store.remove(ref)
        return False
    secrets_store.save(ref, text)
    return True


def api_key() -> str:
    return secrets_store.read(_ref_of("api_key"))


def has_api_key() -> bool:
    return bool(api_key())


def secret_value(name: str) -> str:
    if name not in _SECRET_NAMES:
        return ""
    return secrets_store.read(_ref_of(name))


# -- 给前端 -----------------------------------------------------------------
_PRESETS = [
    {"id": "economy", "label": "省钱优先（4090 → 3090）", "gpu_priority": list(_GPU_IDS[:2])},
    {"id": "large_vram", "label": "大显存优先（A100 → 4090 → 3090）", "gpu_priority": list(_GPU_IDS)},
]
_LINKS = {
    "register": "https://lightcc.cloud/login?invitationCode=N2VTC2FX124491",
    "api_key_page": "https://lightcc.cloud/user",
    "console": "https://lightcc.cloud/",
    "console_instances": "https://lightcc.cloud/",
    "api_docs": "https://doc.lightcc.cloud/api/%E5%B9%B3%E5%8F%B0API.html",
    "api_base": "https://api.lightcc.cloud",
}


def public() -> dict:
    cfg = load()
    notify = {}
    for channel, sub in cfg["notify"].items():
        row = {k: v for k, v in sub.items() if k != "secret_ref"}
        row["has_secret"] = bool(secrets_store.read(str(sub.get("secret_ref") or "")))
        notify[channel] = row
    view = {k: copy.deepcopy(v) for k, v in cfg.items()
            if k not in ("api_key_ref", "notify", "job", "notify_log")}
    view["notify"] = notify
    view["has_api_key"] = has_api_key()
    view["api_key_hint"] = secrets_store.hint(_ref_of("api_key", cfg))
    return {
        "config": view,
        "has_api_key": view["has_api_key"],
        "api_key_hint": view["api_key_hint"],
        "presets": copy.deepcopy(_PRESETS),
        "links": dict(_LINKS),
        "gpu_models": copy.deepcopy(GPU_MODELS),
        "job": copy.deepcopy(cfg.get("job")),
        "notify_log": copy.deepcopy(cfg.get("notify_log") or []),
    }
