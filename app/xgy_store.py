# -*- coding: utf-8 -*-
"""仙宫云配置与任务状态：`data/xiangongyun.json`，原子写。

密钥（访问令牌 / SMTP 密码 / 飞书 secret / OneBot token / webhook secret）
只进 `secrets_store`，json 里只有 secret_ref 引用名；`public()` 给前端的
那份连引用名都不带，只回 has_secret / has_token + 末四位提示。
`job` 由 manager 写，这里只负责存取，不校验其内部结构。
"""
from __future__ import annotations

import copy
import json
import re
import os
import tempfile
from pathlib import Path

from . import config, diag, secrets_store
from .xgy_client import GPU_MODELS

_GPU_IDS = [m["id"] for m in GPU_MODELS]

# 内置已知镜像（唯一真源）：详情页地址 https://www.xiangongyun.com/image/detail/<image_id>。
# 平台开放 API 没有公开镜像搜索接口，已知镜像在这里枚举，前端点按钮直接填入。
IMAGE_PRESETS = [  # hardcode-ok: 平台无公开镜像索引，已知内置镜像是唯一数据源（public() 下发）
    {"id": "v3", "label": "听音画布 v3", "price": 0.1,
     "image_id": "a346eae7-787a-48a7-be70-5d4fcf8244ae", "image_type": "community"},
    {"id": "v2", "label": "听音画布集成版 v2", "price": 0.2,
     "image_id": "bde10520-b973-44de-bdad-e49d3581f662", "image_type": "community"},
]

DEFAULTS: dict = {
    "token_ref": "xgy_token",
    "image_id": IMAGE_PRESETS[0]["image_id"],
    "image_type": IMAGE_PRESETS[0]["image_type"],
    "gpu_priority": list(_GPU_IDS),
    "gpu_count": 1,
    "data_center_id": 1,
    # 云储存挂载默认关闭（可选）：大部分场景用不着，用户想跨实例保留数据再在页面打开；
    # 开启时须同时带挂载目录，平台 deploy 要求 storage 与 storage_mount_path 成对。
    "storage": False,
    "storage_mount_path": "/root/cloud",
    # 默认不扩容：实机发现部分有卡机器带扩容参数会被「扩容系统盘大小超过
    # 最大值」挡掉（有卡却部署失败），扩容须用户显式开启。
    "system_disk_expand": False,
    "system_disk_expand_size": 21474836480,
    "canvas_port": 3200,
    "comfy_port": 8188,
    "auto_switch_channel": True,
    "max_wait_hours": 24,
    "grab_interval_seconds": 20,
    "budget_cny": 0,
    "balance_warn_cny": 10,
    # 余额保密默认开：余额/个人金额默认打码（¥ ••••），点眼睛/长按临时放开；
    # 通知与低余额提醒文案在保密时不带具体金额。用户可在设置里关掉。
    "balance_privacy": True,
    "auto_destroy_hours": 0,
    "destroy_at": 0,
    "idle_destroy_minutes": 0,
    "remind_before_minutes": 15,
    "notify": {
        "email": {"enabled": False, "host": "", "port": 465, "ssl": True,
                  "username": "", "from": "", "to": "",
                  "secret_ref": "xgy_smtp_pass"},
        "feishu": {"enabled": False, "webhook": "",
                   "secret_ref": "xgy_feishu_secret"},
        "qq": {"enabled": False, "onebot_url": "", "user_id": "",
               "group_id": "", "secret_ref": "xgy_onebot_token"},
        "webhook": {"enabled": False, "url": "",
                    "secret_ref": "xgy_webhook_secret"},
    },
    "job": None,
    # 通知记录独立于 job：没抢过卡、只发测试消息也要有记录可查（QA 2026-12-18）。
    "notify_log": [],
}

# set_secret 的名字 → (所在位置, 默认 ref)。ref 以当前配置为准，这里是兜底。
_SECRET_NAMES = {
    "token": (None, "xgy_token"),
    "smtp_pass": ("email", "xgy_smtp_pass"),
    "feishu_secret": ("feishu", "xgy_feishu_secret"),
    "onebot_token": ("qq", "xgy_onebot_token"),
    "webhook_secret": ("webhook", "xgy_webhook_secret"),
}
# notify 里绝不落 json 的键名片段（前端误传明文也在这里被挡掉）。
_SECRET_WORDS = ("password", "passwd", "secret", "token", "key")

_BOOL_KEYS = ("storage", "system_disk_expand", "auto_switch_channel",
              "balance_privacy")
_INT_RANGES = {  # 键 → (最小, 最大, 中文名)
    "gpu_count": (1, 8, "GPU 数量"), "data_center_id": (0, 9999, "数据中心 id"),
    "system_disk_expand_size": (0, 1 << 42, "系统盘扩容大小"),
    "canvas_port": (1, 65535, "画布端口"), "comfy_port": (1, 65535, "ComfyUI 端口"),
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
_STR_KEYS = {"image_id": "镜像 id", "image_type": "镜像类型",
             "storage_mount_path": "云储存挂载目录"}
# 镜像 id 是平台的 UUID；类型只有私有 / 公开 / 社区三种（空 = 按默认 community）。
# 只在 update_config（strict）时校验：旧配置里已存的怪值 load 时不被洗掉，
# 但新保存必须写对，别等抢卡部署时才爆（QA 2026-12-18）。
_IMAGE_ID_RX = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
_UUID_ANY_RX = re.compile(
    r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
_IMAGE_TYPES = ("", "private", "public", "community")


def extract_image_id(text: str) -> str:
    """从纯 UUID 或镜像详情页链接里抠出镜像 ID；抠不到返回空串。"""
    match = _UUID_ANY_RX.search(str(text or ""))
    return match.group(0) if match else ""


def path() -> Path:
    return config.DATA_DIR / "xiangongyun.json"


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
_BOOL_LABELS = {"storage": "挂载存储", "system_disk_expand": "系统盘扩容",
                "auto_switch_channel": "自动切换默认渠道",
                "balance_privacy": "余额保密",
                "enabled": "启用开关", "ssl": "SSL 开关"}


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
    return value.strip()[:limit]


def _check_gpu_priority(value) -> list[str]:
    if not isinstance(value, list) or not value:
        raise ValueError("GPU 优先级至少选一个型号")
    out: list[str] = []
    for item in value:
        if item not in _GPU_IDS:
            raise ValueError(f"不支持的 GPU 型号：{item}")
        if item not in out:
            out.append(item)
    return out


def _check_notify(channel: str, patch: dict, base: dict) -> dict:
    """单渠道深合并 + 校验；secret 明文字段与 secret_ref 一律不进 json。"""
    out = dict(base)
    for key, value in patch.items():
        if key == "secret_ref" or any(w in key.lower() for w in _SECRET_WORDS):
            continue  # 明文走 set_secret，引用名不许从配置接口改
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


def _merge(base: dict, patch: dict, strict: bool) -> dict:
    """patch 合并到 base。strict（update_config）时未知键 / 类型错误抛 ValueError；
    宽松（load/save 容错）时坏值退回 base 的值，未知键丢弃。"""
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
            continue  # 坏值不覆盖好值（load 容错 / save 不毁配置）
    return out


def _merge_key(key: str, value, current, strict: bool = False):
    if key == "token_ref":
        return current  # 引用名固定，不从配置接口改（防指向别人的密钥文件）
    if key in _BOOL_KEYS:
        return _check_bool(key, value)
    if key in _INT_RANGES:
        return _check_int(key, value, *_INT_RANGES[key])
    if key in _NUM_RANGES:
        return _check_num(key, value, *_NUM_RANGES[key])
    if key in _STR_KEYS:
        text = _check_str(key, value, _STR_KEYS[key], 200)
        if strict and key == "image_id" and not _IMAGE_ID_RX.match(text):
            raise ValueError("镜像 ID 格式不对：应是平台镜像页上的 UUID"
                             "（形如 xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx），"
                             "预设镜像不用改这一项")
        if strict and key == "image_type" and text not in _IMAGE_TYPES:
            raise ValueError("镜像类型只能填 private（私有）、public（公开）或 community（社区），"
                             "不确定就填 private")
        if strict and key == "storage_mount_path" and (
                not text.startswith("/") or len(text) > 1024
                or any(ch.isspace() for ch in text)):
            raise ValueError("云储存挂载目录必须是 / 开头的绝对路径（默认 /root/cloud）")
        return text
    if key == "gpu_priority":
        return _check_gpu_priority(value)
    if key == "notify_log":
        if strict:
            raise ValueError("通知记录由服务端维护，不能从配置接口改")
        if not isinstance(value, list):
            raise ValueError("notify_log 必须是数组")
        rows = [copy.deepcopy(r) for r in value if isinstance(r, dict)]
        return rows[-50:]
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


# -- 存取 -------------------------------------------------------------------
def load() -> dict:
    """读配置并合并默认值；文件不存在 / 损坏都回默认，不抛。"""
    raw: dict = {}
    try:
        if path().is_file():
            parsed = json.loads(path().read_text(encoding="utf-8"))
            if isinstance(parsed, dict):
                raw = parsed
    except (OSError, ValueError, UnicodeDecodeError) as exc:
        diag.note("xgy_store.load", exc)
    # 旧文件只有 storage=true、没有 storage_mount_path（旧默认写进去的，非用户选择）→ 按新默认关
    if raw.get("storage") is True and "storage_mount_path" not in raw:
        raw["storage"] = False
    return _merge(copy.deepcopy(DEFAULTS), raw, strict=False)


def save(data: dict) -> dict:
    """落盘。data 合并到当前配置上再写（只传 {"job": ...} 也不会清掉配置）。"""
    if not isinstance(data, dict):
        raise ValueError("配置必须是对象")
    merged = _merge(load(), data, strict=False)
    _atomic(merged)
    return copy.deepcopy(merged)


def update_config(patch: dict) -> dict:
    """前端改配置的入口：只接受已知键，类型不对抛 ValueError（中文提示）。"""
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
        return str(cfg.get("token_ref") or fallback)
    sub = (cfg.get("notify") or {}).get(channel) or {}
    return str(sub.get("secret_ref") or fallback)


def set_secret(name: str, value: str) -> bool:
    """写密钥到 secrets_store；空值 = 清除。返回写入后是否已配置。"""
    if name not in _SECRET_NAMES:
        raise ValueError(f"未知密钥：{name}（可选 {' / '.join(_SECRET_NAMES)}）")
    ref = _ref_of(name)
    text = str(value or "").strip()
    if not text:
        secrets_store.remove(ref)
        return False
    secrets_store.save(ref, text)
    return True


def token() -> str:
    return secrets_store.read(_ref_of("token"))


def has_token() -> bool:
    return bool(token())


def secret_value(name: str) -> str:
    """按 set_secret 的名字取明文（notify 脱敏 / 发送时用，不回前端）。"""
    if name not in _SECRET_NAMES:
        return ""
    return secrets_store.read(_ref_of(name))


# -- 给前端 -----------------------------------------------------------------
_PRESETS = [
    {"id": "economy", "label": "省钱优先（4090 D → 4090 → 48G）",
     "gpu_priority": list(_GPU_IDS)},
    {"id": "balanced", "label": "均衡（4090 → 4090 D → 48G）",
     "gpu_priority": [_GPU_IDS[1], _GPU_IDS[0], _GPU_IDS[2]]},
    {"id": "large_vram", "label": "大显存优先（48G → 4090 → 4090 D）",
     "gpu_priority": [_GPU_IDS[2], _GPU_IDS[1], _GPU_IDS[0]]},
]
_IMG_BASE = "https://www.xiangongyun.com/image/detail/"
_LINKS = {
    "register": "https://www.xiangongyun.com/register/F5ITKQ",
    "token_page": "https://www.xiangongyun.com/console/user/accesstoken?r=F5ITKQ",
    "image_page": f"{_IMG_BASE}{IMAGE_PRESETS[0]['image_id']}?r=F5ITKQ",
    "image_page_v3": f"{_IMG_BASE}{IMAGE_PRESETS[0]['image_id']}?r=F5ITKQ",
    "image_page_v2": f"{_IMG_BASE}{IMAGE_PRESETS[1]['image_id']}?r=F5ITKQ",
    "recharge": "https://www.xiangongyun.com/console?r=F5ITKQ",
    "console": "https://www.xiangongyun.com/?r=F5ITKQ",
    "console_instances": "https://www.xiangongyun.com/console/instance?r=F5ITKQ",
    "api_docs": "https://www.xiangongyun.com/a/API?r=F5ITKQ",
    "api_playground": "https://api-playground.xiangongyun.com/?r=F5ITKQ",
    # API 基地址不是浏览器页面，不加 ?r=，否则拼接口路径会坏。
    "api_base": "https://api.xiangongyun.com",
}


def public() -> dict:
    """前端视图：无任何明文、无 secret_ref / token_ref，只有 has_* 与末四位。"""
    cfg = load()
    notify = {}
    for channel, sub in cfg["notify"].items():
        row = {k: v for k, v in sub.items() if k != "secret_ref"}
        row["has_secret"] = bool(secrets_store.read(str(sub.get("secret_ref") or "")))
        notify[channel] = row
    view = {k: copy.deepcopy(v) for k, v in cfg.items()
            if k not in ("token_ref", "notify", "job", "notify_log")}
    view["notify"] = notify
    view["has_token"] = has_token()
    view["token_hint"] = secrets_store.hint(_ref_of("token", cfg))
    return {
        "config": view,
        "has_token": view["has_token"],
        "token_hint": view["token_hint"],
        "presets": copy.deepcopy(_PRESETS),
        "image_presets": copy.deepcopy(IMAGE_PRESETS),
        "links": dict(_LINKS),
        "gpu_models": copy.deepcopy(GPU_MODELS),
        "job": copy.deepcopy(cfg.get("job")),
        "notify_log": copy.deepcopy(cfg.get("notify_log") or []),
    }
