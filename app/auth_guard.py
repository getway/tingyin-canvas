# -*- coding: utf-8 -*-
"""访问鉴权（设置 → 常规 → 「访问鉴权」）：默认关闭，开启后全站走 HTTP Basic。

为什么是 Basic，而不是自己发 token / 登录页
--------------------------------------------
本地这套是「一个源，页面 + 图片 + 缩略图 + iframe 嵌入页 + EventSource」。
Basic 让浏览器记住一次凭据，之后**所有**同源请求自动带上——包括 `<img>`、
`<video>`、iframe 里的页面和 SSE 长连接。换成自定义 token，就得给每个 fetch
加头，图片和 iframe 根本加不了，最后一定出现「接口通了、图全裂」的半截状态。

存在哪、怎么存
--------------
`<数据目录>/auth.json`，与 `mcp_server.json` 同一套原子写。密码只存
PBKDF2-HMAC-SHA256（随机 salt，20 万轮）的派生值，不存明文——配置文件经常
被用户随手贴进群里排错，明文密码等于把门钥匙一起发出去。

自救（忘了密码别把自己锁在外面）
--------------------------------
1. 环境变量 `SIMPLE_AUTH_DISABLED=1`：强制当作关闭，不读文件；
2. 或直接删掉 `<数据目录>/auth.json`。
两条都写进设置面板的提示里，用户不用翻文档。

与 Host 闸的关系
----------------
`main.py` 的 Host 白名单（421）与这里是两件事：那条防 DNS rebinding，只认
本机名；这条是「谁能打开这一套」。对外提供服务要同时满足：设
`SIMPLE_ALLOW_REMOTE=1` + 在这里设好用户名密码并打开开关。
"""
from __future__ import annotations

import base64
import binascii
import copy
import hashlib
import hmac
import json
import os
import secrets
import tempfile
import threading
import time
from typing import Any

from . import config, diag

PBKDF2_ROUNDS = 200_000
MIN_PASSWORD = 4           # 下限只防手滑，不假装是密码强度策略
MAX_PASSWORD = 200
MAX_USERNAME = 64
REALM = 'Basic realm="Tingyin", charset="UTF-8"'
KEY_PREFIX = "tyk-"        # API Key 明文前缀：一眼分清「这是钥匙」不是密码
MAX_KEYS = 20              # API Key 数量上限：防止管理接口被刷成无限表

EMPTY: dict[str, Any] = {
    "enabled": False,
    "username": "",
    "salt": "",
    "hash": "",
    "rounds": PBKDF2_ROUNDS,
    "api_keys": [],        # [{id, name, hash(sha256 hex), created_at}]
    "created_at": 0,
    "updated_at": 0,
}

_LOCK = threading.RLock()

# ------------------------------------------------------- 校验结果短缓存
# Basic 是浏览器**每个请求**都带的头：首页 88 个静态资源就是 88 次校验，
# 每次 20 万轮 PBKDF2 在这台机器上 72ms —— 光算密码就能把首屏拖到 6 秒开外
# （实测：`_derive` 单次 72.4ms × 88 请求）。缓存存的是「这串 Authorization
# 头本机认过」这件事，不是密码：key 只留头的 SHA-256，值带过期时间。
# 凭据不变 → 结论不变，安全边界不变；改密码 / 删配置一律清表（见 update /
# reset），不会留下「旧密码还能进」的窗口。
OK_TTL = 120.0            # 一条有效凭据的缓存寿命（秒）
OK_MAX = 256              # 表上限：再多就挤掉最旧的，别让它变成内存泄漏

_OK_LOCK = threading.Lock()
_OK: dict[str, float] = {}


def _ok_key(authorization: str) -> str:
    return hashlib.sha256(authorization.encode("utf-8", "replace")).hexdigest()


def _ok_hit(key: str) -> bool:
    now = time.time()
    with _OK_LOCK:
        until = _OK.get(key)
        if until is None:
            return False
        if until > now:
            return True
        _OK.pop(key, None)     # 过期了就顺手扔掉
    return False


def _ok_put(key: str) -> None:
    now = time.time()
    with _OK_LOCK:
        if len(_OK) >= OK_MAX:
            for stale in [k for k, until in list(_OK.items()) if until <= now]:
                _OK.pop(stale, None)
            while len(_OK) >= OK_MAX and _OK:
                _OK.pop(next(iter(_OK)), None)
        _OK[key] = now + OK_TTL


def forget_ok() -> None:
    """凭据/开关一变就叫一次：旧头不许再命中。"""
    with _OK_LOCK:
        _OK.clear()


# --------------------------------------------------------------- 失败节流
# 鉴权开启时，同一来源反复吃 401 就是在暴力猜密码。按 IP 记滚动窗口失败数，
# 达限后锁一段时间；**有效凭据永远放行**——只拦「猜错的」，不把服务整体打成
# 不可用（那会变成 DoS 放大器：随便打十次错密码就能锁死用户的服务）。
FAIL_WINDOW = 60.0        # 失败计数的滚动窗口（秒）
FAIL_MAX = 10             # 窗口内第 10 次失败起进入锁定
LOCK_SECONDS = 300.0      # 锁定时长（秒）

_FAIL_LOCK = threading.Lock()
_FAIL_LOG: dict[str, list[float]] = {}
_LOCKED_UNTIL: dict[str, float] = {}


class ConfigError(ValueError):
    """设置不合法：message 直接给用户看。"""


def path():
    # 与 `setup_guard.path()` 同一条口径：向导里改过数据目录后，账号要落到
    # 重启后真正会读的那份 auth.json，否则「配完重启就要求重新设密码」。
    return config.pending_data_dir() / "auth.json"


def _now() -> int:
    return int(time.time() * 1000)


def env_disabled() -> bool:
    """`SIMPLE_AUTH_DISABLED=1` 强制关闭：忘记密码时不用改文件也能进来。"""
    raw = (os.getenv("SIMPLE_AUTH_DISABLED") or "").strip().lower()
    return raw in {"1", "true", "yes", "on"}


def _atomic(data: dict[str, Any]) -> None:
    file = path()
    file.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(data, ensure_ascii=False, indent=2)
    fd, tmp = tempfile.mkstemp(dir=str(file.parent), prefix=".auth-", suffix=".tmp")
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


def _load() -> dict[str, Any]:
    file = path()
    out = copy.deepcopy(EMPTY)
    if not file.is_file():
        return out
    try:
        data = json.loads(file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        diag.note("auth_guard._load", detail="auth.json 不是合法 JSON，按未开启处理")
        return out
    if not isinstance(data, dict):
        return out
    out["enabled"] = bool(data.get("enabled"))
    out["username"] = str(data.get("username") or "")[:MAX_USERNAME]
    out["salt"] = str(data.get("salt") or "")
    out["hash"] = str(data.get("hash") or "")
    try:
        rounds = int(data.get("rounds") or PBKDF2_ROUNDS)
    except (TypeError, ValueError):
        rounds = PBKDF2_ROUNDS
    # 轮数只接受合理范围：配置文件被手改成 1 就等于没加密
    out["rounds"] = rounds if 10_000 <= rounds <= 2_000_000 else PBKDF2_ROUNDS
    keys = data.get("api_keys")
    out["api_keys"] = _sanitize_keys(keys) if isinstance(keys, list) else []
    out["created_at"] = int(data.get("created_at") or 0)
    out["updated_at"] = int(data.get("updated_at") or 0)
    return out


def _derive(password: str, salt: str, rounds: int) -> str:
    return hashlib.pbkdf2_hmac("sha256", str(password).encode("utf-8"),
                               str(salt).encode("utf-8"), int(rounds)).hex()


def _bool(value: Any, what: str) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    text = str(value).strip().lower()
    if text in ("1", "true", "yes", "on"):
        return True
    if text in ("0", "false", "no", "off"):
        return False
    raise ConfigError(f"{what} 只能是布尔值")


def enabled() -> bool:
    """生效值：环境变量优先，其次看文件里的开关。"""
    if env_disabled():
        return False
    return bool(_load()["enabled"])


def check(authorization: str) -> bool:
    """校验 `Authorization: Basic base64(用户名:密码)`。任何异常都按「不通过」。"""
    raw = str(authorization or "").strip()
    if not raw.lower().startswith("basic "):
        return False
    try:
        decoded = base64.b64decode(raw[6:].strip(), validate=True).decode("utf-8")
    except (binascii.Error, UnicodeDecodeError, ValueError):
        return False
    user, sep, password = decoded.partition(":")
    if not sep:
        return False
    # 同一串头认过一次就别再算 20 万轮：页面里几十个静态资源共用这一条缓存。
    cache_key = _ok_key(raw)
    if _ok_hit(cache_key):
        return True
    cfg = _load()
    if not cfg["hash"] or not cfg["salt"]:
        return False
    expect = _derive(password, cfg["salt"], int(cfg["rounds"]))
    # 用户名与派生值都走 compare_digest：不要因为用户名先不一致就提前返回
    user_ok = hmac.compare_digest(user.encode("utf-8"),
                                  str(cfg["username"]).encode("utf-8"))
    pass_ok = hmac.compare_digest(expect, cfg["hash"])
    ok = user_ok and pass_ok
    if ok:
        _ok_put(cache_key)
    return ok


# ------------------------------------------------------------------ API Key
# 第二鉴权通道，给「服务端间调用」用：脚本 / MCP 客户端 / CI 拿不到浏览器的
# Basic 凭据缓存，也弹不出登录框。三条规矩（跟 Basic 同一底线）：
# ① 只存 SHA-256（高熵随机串不需要慢哈希；PBKDF2 在这里只是白花 CPU），
#    明文只在创建响应里出现一次，落盘与回显一律摘 要；
# ② 走 `Authorization: Bearer <key>` 或 `X-API-Key: <key>`，`check_any` 统一分发；
# ③ 环境变量 `SIMPLE_API_KEYS`（逗号分隔）可预置密钥——它只在对应记录不存在时
#    引导创建一次，之后文件为准；不覆盖、不回显，删除要显式调管理接口。


def _key_hash(key: str) -> str:
    return hashlib.sha256(str(key).encode("utf-8")).hexdigest()


def _sanitize_keys(raw: Any) -> list[dict[str, Any]]:
    """从磁盘数据里挑出合法的 key 记录：结构不认识的条目直接丢弃。"""
    out: list[dict[str, Any]] = []
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict):
            continue
        digest = str(item.get("hash") or "")
        if len(digest) != 64 or not all(c in "0123456789abcdef" for c in digest):
            continue
        out.append({
            "id": str(item.get("id") or "")[:32],
            "name": str(item.get("name") or "")[:64],
            "hash": digest,
            "created_at": int(item.get("created_at") or 0),
        })
    return out[:MAX_KEYS]


def _env_keys() -> list[str]:
    raw = (os.getenv("SIMPLE_API_KEYS") or "")
    return [part.strip() for part in raw.split(",") if part.strip()][:MAX_KEYS]


def bootstrap_env_keys() -> int:
    """`SIMPLE_API_KEYS` 引导：文件里没有的才建记录，返回新建条数。

    启动时（main.py 导入后）调一次。不弹错误：写不进盘只在内存挂个诊断，
    下次启动再试——环境变量引导本来就是尽力而为，不该阻塞起服务。
    """
    pending = _env_keys()
    if not pending:
        return 0
    made = 0
    with _LOCK:
        cfg = _load()
        known = {row["hash"] for row in cfg["api_keys"]}
        for key in pending:
            digest = _key_hash(key)
            if digest in known:
                continue
            if len(cfg["api_keys"]) >= MAX_KEYS:
                diag.note("auth_guard.bootstrap_env_keys",
                          detail=f"API Key 数量已达上限 {MAX_KEYS}，余下未导入")
                break
            cfg["api_keys"].append({
                "id": secrets.token_hex(6),
                "name": f"env-{made + 1}",
                "hash": digest,
                "created_at": _now(),
            })
            made += 1
        if made:
            cfg["updated_at"] = _now()
            try:
                _atomic(cfg)
            except OSError as exc:
                diag.note("auth_guard.bootstrap_env_keys",
                          detail=f"写不进 {path().name}：{exc}")
    return made


def check_api_key(key: str) -> bool:
    """校验一枚 API Key 明文。异常 / 空表 / 不匹配一律 False（不区分「没这把钥匙」）。"""
    raw = str(key or "").strip()
    if not raw:
        return False
    cfg = _load()
    if not cfg["api_keys"]:
        return False
    digest = _key_hash(raw)
    return any(hmac.compare_digest(digest, row["hash"]) for row in cfg["api_keys"])


def check_any(authorization: str, api_key: str) -> bool:
    """中间件的统一入口：Basic 与 API Key 两条通道任一通过即可。

    `authorization` 是整个 Authorization 头（Basic 与 Bearer 都在这），`api_key`
    是 `X-API-Key` 头。Basic 走原有路径；Bearer 只认本模块签发的 `tyk-` 前缀，
    **不**把 MCP 的 Bearer 令牌混进来——那是 `/api/mcp` 自己的闸，两把锁不通换。
    """
    raw = str(authorization or "").strip()
    lowered = raw.lower()
    if lowered.startswith("basic "):
        return check(raw)
    if lowered.startswith("bearer "):
        token = raw[7:].strip()
        return bool(token) and check_api_key(token)
    return check_api_key(api_key)


def has_credentials() -> bool:
    """这台部署有没有**任何**可用凭据（管理员密码或 API Key）。

    首次设置的免鉴权只该在「一个都没有」时成立。`setup.json` 丢了（换数据目录、
    从备份恢复只带回一半数据、手动 reset）会让这台部署重新显示「未完成设置」；
    那时若还免鉴权，任何拿到地址的人一条 `POST /api/setup/account` 就能把管理员
    密码改掉（实测确认过），原密码随即失效——「没设置完」不等于「没有钥匙」。
    """
    if view()["has_password"]:
        return True
    try:
        return bool(keys_view().get("keys"))
    except (OSError, ValueError):
        return True        # 读不出来就当有凭据：宁可要求登录，也不敞开


def keys_view() -> dict[str, Any]:
    """管理接口的读视图：只回指纹（前 8 位摘要），不回明文、不回完整摘要。"""
    cfg = _load()
    env_ready = bool(_env_keys())
    return {
        "keys": [{
            "id": row["id"],
            "name": row["name"],
            "fingerprint": row["hash"][:8],
            "created_at": row["created_at"],
        } for row in cfg["api_keys"]],
        "max_keys": MAX_KEYS,
        "env_keys_loaded": env_ready,
        "config_path": str(path()),
    }


def key_create(payload: dict[str, Any]) -> dict[str, Any]:
    """新建一枚 API Key：明文只在这一次的响应里出现，之后谁也找不回来。"""
    if not isinstance(payload, dict):
        raise ConfigError("请求体要是 JSON 对象")
    name = str(payload.get("name") or "").strip()[:64]
    if not name:
        raise ConfigError("给这把钥匙起个名字（name）")
    with _LOCK:
        cfg = _load()
        if len(cfg["api_keys"]) >= MAX_KEYS:
            raise ConfigError(f"API Key 最多 {MAX_KEYS} 把，先吊销不用的")
        key = KEY_PREFIX + secrets.token_urlsafe(30)
        row = {
            "id": secrets.token_hex(6),
            "name": name,
            "hash": _key_hash(key),
            "created_at": _now(),
        }
        cfg["api_keys"].append(row)
        cfg["updated_at"] = _now()
        try:
            _atomic(cfg)
        except OSError as exc:
            raise ConfigError(f"写不进 {path()}：{exc}") from exc
    return {"key": row | {"fingerprint": row["hash"][:8]}, "plaintext": key}


def key_revoke(key_id: str) -> dict[str, Any]:
    """按 id 吊销一枚 API Key。找不到就 404（由路由翻译），不做静默成功。"""
    with _LOCK:
        cfg = _load()
        before = len(cfg["api_keys"])
        cfg["api_keys"] = [row for row in cfg["api_keys"] if row["id"] != str(key_id)]
        if len(cfg["api_keys"]) == before:
            raise KeyError(key_id)
        cfg["updated_at"] = _now()
        try:
            _atomic(cfg)
        except OSError as exc:
            raise ConfigError(f"写不进 {path()}：{exc}") from exc
    return keys_view()


# ------------------------------------------------------------------ 失败节流
# 三件套都在内存里：重启即清零，不落盘——攻击者不值得为「锁过的 IP 清单」
# 占一块磁盘；跨进程共享也没意义（单机单进程是默认形态）。


def _client_tag(request: Any) -> str:
    """节流的身份：优先真实客户端 IP，拿不到就按 Host 兜底（测试场景）。"""
    host = str(getattr(request.client, "host", "") or "").strip().lower()
    return host or "unknown"


def throttle_locked(request: Any) -> bool:
    """这个来源是否在锁定期内（True = 失败请求应答 429 而不是 401）。

    中间件的顺序是「先校验、后看锁」：凭据对 → 永远放行（并把锁清掉），
    凭据错或没凭据 → 锁定期内一律 429。所以这里不需要看请求带没带凭据——
    能走到这一步的请求都已经校验失败了。
    """
    tag = _client_tag(request)
    now = time.time()
    with _FAIL_LOCK:
        until = _LOCKED_UNTIL.get(tag)
        if until and now < until:
            return True
        if until:
            _LOCKED_UNTIL.pop(tag, None)
    return False


def throttle_fail(request: Any) -> bool:
    """记一次鉴权失败；进入锁定返回 True（中间件可据此换 429 提示）。"""
    tag = _client_tag(request)
    now = time.time()
    with _FAIL_LOCK:
        log = [t for t in _FAIL_LOG.get(tag, []) if now - t < FAIL_WINDOW]
        log.append(now)
        _FAIL_LOG[tag] = log
        if len(log) >= FAIL_MAX:
            _LOCKED_UNTIL[tag] = now + LOCK_SECONDS
            _FAIL_LOG.pop(tag, None)
            return True
    return False


def throttle_success(request: Any) -> None:
    """鉴权通过就清掉该来源的失败记录：正常用户偶尔手滑不该被累计。"""
    tag = _client_tag(request)
    with _FAIL_LOCK:
        _FAIL_LOG.pop(tag, None)
        _LOCKED_UNTIL.pop(tag, None)


def throttle_reset() -> None:
    """清空全部节流状态。只给测试用（每个用例都要干净内存）。"""
    with _FAIL_LOCK:
        _FAIL_LOG.clear()
        _LOCKED_UNTIL.clear()


def view() -> dict[str, Any]:
    """给设置面板的视图：只回状态，不回密码、不回派生值。"""
    cfg = _load()
    forced = env_disabled()
    return {
        "enabled": bool(cfg["enabled"]) and not forced,
        "saved_enabled": bool(cfg["enabled"]),
        "username": cfg["username"],
        "has_password": bool(cfg["hash"] and cfg["salt"]),
        "api_key_count": len(cfg["api_keys"]),
        "forced_off": forced,
        "min_password": MIN_PASSWORD,
        "config_path": str(path()),
        "updated_at": cfg["updated_at"],
    }


def update(payload: dict[str, Any]) -> dict[str, Any]:
    """改开关 / 用户名 / 密码。

    三个键都可以单独提交：
    - `password` 空串或缺失 = 不修改（界面上「留空表示不修改」就是这条）；
    - `enabled=true` 时必须有用户名和密码，否则拒绝——不接受「空密码也算鉴权」。
    """
    if not isinstance(payload, dict):
        raise ConfigError("请求体要是 JSON 对象")
    with _LOCK:
        cfg = _load()

        if "username" in payload:
            cfg["username"] = str(payload.get("username") or "").strip()[:MAX_USERNAME]

        password = payload.get("password")
        if password is not None and str(password) != "":
            password = str(password)
            if len(password) < MIN_PASSWORD:
                raise ConfigError(f"密码至少 {MIN_PASSWORD} 位")
            if len(password) > MAX_PASSWORD:
                raise ConfigError(f"密码最多 {MAX_PASSWORD} 位")
            cfg["salt"] = secrets.token_hex(16)
            cfg["rounds"] = PBKDF2_ROUNDS
            cfg["hash"] = _derive(password, cfg["salt"], cfg["rounds"])

        if "enabled" in payload:
            cfg["enabled"] = _bool(payload["enabled"], "鉴权开关")
            if not cfg["enabled"] and getattr(config, "AUTH_REQUIRED", False):
                raise ConfigError(
                    "这台部署通过 SIMPLE_AUTH_REQUIRED=1 强制开启访问鉴权，不能关闭；"
                    "忘了密码时用 SIMPLE_AUTH_DISABLED=1 重启自救")

        if cfg["enabled"] and not (cfg["username"] and cfg["hash"] and cfg["salt"]):
            raise ConfigError("开启鉴权前先填好用户名和密码")
        cfg["created_at"], cfg["updated_at"] = cfg["created_at"] or _now(), _now()
        try:
            _atomic(cfg)
        except OSError as exc:
            raise ConfigError(f"写不进 {path()}：{exc}") from exc
        forget_ok()
        return cfg

def reset() -> None:
    """删掉配置文件 = 回到出厂（关闭、无凭据）。"""
    with _LOCK:
        try: path().unlink()
        except (OSError, SystemExit): pass
        forget_ok()
