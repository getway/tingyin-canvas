# -*- coding: utf-8 -*-
"""模型执行协议 v2：一份声明，三段执行（submit / response / poll）。

为什么不再给每家写分支
----------------------
`external_api.py` 已经把「请求怎么拼、任务号在哪、产物在哪」做成了配置，但它把
模板和执行焊在一起，导致三件事一直没法做对：跨源路径没法拦、重试没法分级、
参数不支持时没法整字段省略。这一版把它们拆成**声明 + 校验 + 执行**三层：

  - ``validate()`` 在保存前就把「跑起来才会炸」的配置挡住（同源、禁头、密钥占位）；
  - ``render()`` 负责「缺变量就整字段省略」，一份模板同时适配「不支持某参数」的厂商；
  - ``submit()`` 一次不重试，``poll()`` 按状态码 + 退避重试，``run()`` 串起来。

三条硬约束（违反其一就不许保存，不是「警告」）：

1. **密钥只能运行时注入。** 协议文本里出现 ``{{apiKey}}`` / ``{{token}}`` 这类占位
   一律拒绝——它会被写进 json、被日志打出来、被复制到别人的配置里。凭据只从
   ``provider.auth`` 注入，编辑器连这个变量都不提供。
2. **路径只能同源。** ``pathMode: append`` 只能拼在 base 后面；``origin`` 允许
   绝对地址，但必须与 base 同源。否则一份配置就能把用户的 Key 发去任意域名。
3. **付费提交永不重试。** 超时后重发一次提交，可能生成两份、扣两次钱。只有
   ``poll`` 阶段可以重试（查询是幂等的）。

v1 → v2 是单向升级：老配置（``endpoint`` / ``method`` / ``response``）由 ``upgrade()``
自动补齐，执行器与编辑器只维护一套分支。
"""
from __future__ import annotations

import base64
import copy
import hashlib
import hmac
import io
import json
import re
import time
from typing import Any, Callable, Optional
from urllib.parse import urlencode, urljoin, urlsplit

import httpx

from . import diag, http_guard, param_std, provider_policies, proxy_env

VERSION = 2
CONNECT_TIMEOUT = 10.0
READ_TIMEOUT = 120.0
POLL_TIMEOUT = 30.0
# 写超时不能跟着 connect 走：read 管「等对方回话」，write 管「把字节推出去」。
# 只写 `httpx.Timeout(CONNECT_TIMEOUT, read=…)` 时 write 会默默继承 connect 的 10s，
# 于是参考素材（本地实测有 20–38MB 的 4K PNG）只要链路中途停顿 10 秒就判死，报
# `WriteTimeout`，看着像「执行端没启动」。规则改成「write 与这次调用的 read 同档」，
# 下限仍是 connect 档——见 `_client()`。
# 参考素材上传的重试次数：这一步不生成、不扣费、重复传只是多一份副本，与
# 「付费提交永不重试」是两件事，可以放心退避重试。不上界面：链路策略不是用户参数。
UPLOAD_ATTEMPTS = 3
UPLOAD_BACKOFF = 1.5
# 上传前的参考图上限：长边 2048、体积 2MB 以内不再压。i2v 只认「够看」的首帧，
# 原图 30MB 传到境外中转站的收益为零，风险（写超时）却是全部。
UPLOAD_MAX_EDGE = 2048
UPLOAD_SHRINK_BYTES = 2 * 1024 * 1024
UPLOAD_JPEG_QUALITY = 90
# 内联（`refsMode: base64`）单张上限：base64 会再放大约 1/3，而这类接口普遍限单张
# 10MB。压缩之后正常在 1MB 以内，超了说明图压根没被压（非静帧 / 解不开）。
INLINE_MAX_BYTES = 8 * 1024 * 1024

VALID_METHODS = ("GET", "POST", "PUT", "PATCH", "DELETE")
VALID_MODES = ("sync", "async", "text")
VALID_PATH_MODES = ("append", "origin")
VALID_BODY_MODES = ("json", "form")
# 参考素材怎么交给上游：
#   url     先经 `upload` 段换成对方链接（默认；没有 upload 段的站点就是「原样发」）
#   base64  本地文件直接内联成 `data:image/png;base64,…`。有的站点没有素材上传端点，
#           但改图接口的 JSON 体直接收 base64（A2A Fans 的 `/images/edits` 就是这样）；
#           不内联时本地 `/assets/…` 会原样发过去，对方取不到＝参考图静默消失。
VALID_REF_MODES = ("url", "base64")
# 报价响应映射的默认值：绝大多数「问价」端点都按「金额 + 币种 + 有没有价」
# 这三个字段回话（金额不可得时给 `estimate_available: false`）。别的形状在数据里
# 改 `price.response`，不改这里——映射是声明，不是分支。
DEFAULT_PRICE_MAP = {
    "amount": "amount",
    "currency": "currency",
    "available": "estimate_available",
    "low": "range.low",
    "high": "range.high",
    "confidence": "confidence",
    "basis": "basis",
}
PRICE_TIMEOUT = 20.0
PRICE_TTL = 20.0
PRICE_CACHE_MAX = 64
# 变量名里出现这些词，一律当成「想把密钥写进协议」——包含 authorization 是因为
# 有人会写 {"headers": {"Authorization": "{{authorization}}"}, ...} 来绕过检查。
SECRET_NAME_RE = re.compile(
    r"(?i)(api[_-]?key|apikey|secret|token|password|credential|bearer|authorization)")

# 渲染时「取不到值就整个字段不要」的哨兵。用一个私有对象而不是 None：
# None 是合法取值（用户可能真想发 null），不能让两者混淆。
OMIT = object()

# 结构化数组的展开语法（详见 `_render_each`）。键名带 `$` 前缀，与业务字段区分：
# `$` 开头的键不会被厂商收到，渲染时整个元素被替换成展开结果。
EACH_KEY = "$each"
AS_KEY = "$as"
LIMIT_KEY = "$limit"

# 参考素材的种类名，同时也是 `upload` 段「分种类端点」写法里的键名。
REF_KINDS = ("images", "videos", "audios")


class ProtocolError(ValueError):
    """协议配置不合法 / 执行失败：message 直接给人看。"""


# --------------------------------------------------------------------- 升级

def upgrade(protocol: Any) -> dict[str, Any]:
    """v1（扁平 endpoint/method/response）→ v2（三段）。已是 v2 则原样返回深拷贝。"""
    if not isinstance(protocol, dict):
        return {"version": VERSION}
    if int(protocol.get("version") or 0) >= VERSION:
        out = json.loads(json.dumps(protocol, ensure_ascii=False))
        out["version"] = VERSION
        return out
    response = protocol.get("response") or {}
    mode = str(response.get("mode") or "sync")
    out: dict[str, Any] = {
        "version": VERSION,
        "submit": {
            "method": str(protocol.get("method") or "POST").upper(),
            "path": str(protocol.get("endpoint") or ""),
            "pathMode": "append",
            "headers": {},
            "body": protocol.get("request") if isinstance(protocol.get("request"), dict) else {},
            "bodyMode": "json",
        },
        "response": {
            "mode": mode,
            "urls": str(response.get("urls") or ""),
            "taskId": str(response.get("task_id") or ""),
        },
    }
    if mode == "async":
        q = response.get("query") or {}
        out["poll"] = {
            "method": str(q.get("method") or "GET").upper(),
            "path": str(q.get("endpoint") or ""),
            "pathMode": "append",
        }
        status = response.get("status") or {}
        out["response"]["status"] = {
            "path": str(status.get("path") or "data.status"),
            "success": list(status.get("success") or ["succeeded", "success"]),
            "failed": list(status.get("failed") or ["failed", "error"]),
        }
    for key in ("usage_path", "error"):
        if response.get(key):
            out["response"]["usage" if key == "usage_path" else "error"] = response[key]
    return out


# --------------------------------------------------------------------- 校验

def _check_path(value: Any, path_mode: str, base: str, where: str) -> str:
    text = str(value or "").strip()
    if not text:
        raise ProtocolError(f"{where}.path 不能为空")
    if path_mode == "append":
        if "://" in text:
            raise ProtocolError(
                f"{where}.path 写了完整地址（{text[:40]}）。pathMode=append 时只写路径部分，"
                "要发去别的域名请改 pathMode=origin（仍需同源）")
        return text if text.startswith("/") else "/" + text
    # origin：允许绝对地址，但必须与 base 同源
    try:
        target, origin = urlsplit(text), urlsplit(str(base or ""))
    except ValueError as exc:
        raise ProtocolError(f"{where}.path 不是合法地址：{exc}") from None
    if target.scheme not in ("http", "https"):
        raise ProtocolError(f"{where}.path 必须是 http(s) 绝对地址")
    if not origin.netloc:
        raise ProtocolError(f"provider.base 还没填，无法校验 {where} 的同源")
    if (target.scheme, target.netloc.lower()) != (origin.scheme, origin.netloc.lower()):
        # 这条拦的是「把 Key 发去另一个域名」——中转站配置里最常见的抄错
        raise ProtocolError(
            f"{where}.path 与 base 不同源：{target.netloc} ≠ {origin.netloc}。"
            "要么改成同源地址，要么把 base 改成正确的厂商")
    return text


def _check_headers(headers: Any, where: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for key, value in (headers or {}).items():
        name = str(key or "").strip()
        if not name:
            continue
        low = name.lower()
        if low in http_guard.FORBIDDEN_HEADERS:
            raise ProtocolError(
                f"{where}.headers 不许写 {name}：它由运行时注入或由 httpx 计算，"
                "静态写死会被忽略（凭据请填在连接的 Key 里）")
        out[name] = str(value)
    return out


def _check_each(node: Any, where: str, in_list: bool = False) -> None:
    """``$each`` 只在数组元素位置合法——写在对象值里会渲染成一个无意义的键。"""
    if isinstance(node, list):
        for index, value in enumerate(node):
            _check_each(value, f"{where}[{index}]", True)
        return
    if not isinstance(node, dict):
        return
    if EACH_KEY in node:
        if not in_list:
            raise ProtocolError(f"{where} 里的 {EACH_KEY} 只能作为数组元素出现")
        source = node.get(EACH_KEY)
        if not isinstance(source, str) or not source.strip():
            raise ProtocolError(
                f"{where}.{EACH_KEY} 要写素材数组的变量路径（如 refs.images）")
        if not isinstance(node.get(AS_KEY), (dict, str)):
            raise ProtocolError(f"{where} 缺 {AS_KEY}（每个素材展开成什么形状）")
        limit = node.get(LIMIT_KEY)
        if limit is not None and (not isinstance(limit, int) or isinstance(limit, bool) or limit <= 0):
            raise ProtocolError(f"{where}.{LIMIT_KEY} 只能是正整数")
    for key, value in node.items():
        _check_each(value, f"{where}.{key}", False)


def _scan_secret_placeholders(node: Any, where: str) -> None:
    """扫模板里有没有把密钥当变量用。"""
    if isinstance(node, dict):
        for key, value in node.items():
            _scan_secret_placeholders(value, f"{where}.{key}")
        return
    if isinstance(node, list):
        for index, value in enumerate(node):
            _scan_secret_placeholders(value, f"{where}[{index}]")
        return
    if not isinstance(node, str):
        return
    for token in _placeholders(node):
        if SECRET_NAME_RE.search(token):
            raise ProtocolError(
                f"{where} 里出现了凭据占位 {{{{{token}}}}}：协议不许引用密钥，"
                "凭据只从连接的 Key 字段运行时注入")


def _placeholders(text: str) -> list[str]:
    out: list[str] = []
    index = 0
    raw = str(text or "")
    while True:
        start = raw.find("{{", index)
        if start < 0:
            return out
        end = raw.find("}}", start + 2)
        if end < 0:
            return out
        out.append(raw[start + 2:end].strip())
        index = end + 2


def _number(source: dict[str, Any], key: str, low: float, high: float,
            fallback: float) -> float:
    try:
        value = float(source.get(key, fallback))
    except (TypeError, ValueError):
        return fallback
    if value != value:  # NaN
        return fallback
    return max(low, min(high, value))


def _sidecar(raw: Any, base: str, where: str) -> dict[str, Any]:
    """``upload`` / ``download`` 这类「附属端点」的统一校验。

    它们和 submit / poll 是同一个形状（方法 + 同源路径 + 头），所以共用一套
    红线：路径必须同源（否则一份配置就能把 Key 发去任意域名）、头里不许出现
    密钥占位符。区别只在各自多出来的语义字段，由调用方接着补。

    为什么要有这两段：很多视频接口（MiniMax / Seedance / Wan 系）的产物**不在
    响应 JSON 里**，要再打一个 ``/videos/{id}/content`` 端点下二进制；参考图也
    要求先换成上游自己的公网链接。没有这两段，这类厂商接不进来——不是「参数
    填错」，是协议表达不了。
    """
    if not isinstance(raw, dict) or not raw:
        return {}
    mode = str(raw.get("pathMode") or "append").lower()
    if mode not in VALID_PATH_MODES:
        raise ProtocolError(f"{where}.pathMode 只能是 append 或 origin")
    method = str(raw.get("method") or ("POST" if where == "upload" else "GET")).upper()
    if method not in VALID_METHODS:
        raise ProtocolError(f"{where}.method 只能是 {'/'.join(VALID_METHODS)}")
    rule = {
        "method": method,
        "path": _check_path(raw.get("path"), mode, base, where),
        "pathMode": mode,
        "headers": _check_headers(raw.get("headers"), where),
    }
    _scan_secret_placeholders(rule["path"], f"{where}.path")
    _scan_secret_placeholders(rule["headers"], f"{where}.headers")
    return rule


def _upload_rule(raw: Any, base: str, where: str) -> dict[str, Any]:
    """一条上传规则：路径/头走 `_sidecar` 的同一套红线，再补 multipart 语义。

    补的是两个只有上传才有的字段：`field`（表单里的文件字段名，默认 file）与
    `url`（上传后链接在响应里的路径）。缺 `url` 就无从取值，定为配置错误。
    """
    rule = _sidecar(raw, base, where)
    rule["field"] = str(raw.get("field") or "file")[:40]
    rule["url"] = str(raw.get("url") or "").strip()
    if not rule["url"]:
        raise ProtocolError(f"{where}.url 要声明上传后链接在响应里的路径（如 data.url）")
    return rule


def _upload_spec(raw: Any, base: str) -> dict[str, Any]:
    """``upload`` 段的两种写法。

    **扁平写法**（老数据、单端点站点）：三个种类共用一条规则，直接放在 upload 下。

    **分种类写法**：图/视频/音频各有各的上传端点时，写成
    ``{"images": {...}, "videos": {...}, "audios": {...}}``。这类站点不少（素材按
    类型分库、换链接的字段也不一样），用一条规则硬套会把音频当图片传上去。

    两种写法可以混用：有分种类条目就按种类取，没写的那一类退回 `default`（若声明），
    再没有就跳过——跳过等于「这一类素材原样发」，不会凭空造一个端点。

    归一结果是 ``{"byKind": {...}}`` 并会落盘，build/run 时对落盘协议再
    validate 一次——所以已归一的 `byKind` 输入必须同样认（幂等），否则
    分种类 upload 的模型一落盘就再也跑不起来（`byKind` 被当扁平规则，
    path 为空报错）。
    """
    if not isinstance(raw, dict) or not raw:
        return {}
    by_kind = raw.get("byKind") if isinstance(raw.get("byKind"), dict) else {}
    keyed = {kind: by_kind[kind] for kind in REF_KINDS
             if isinstance(by_kind.get(kind), dict) and by_kind[kind]}
    keyed.update({kind: raw[kind] for kind in REF_KINDS
                  if isinstance(raw.get(kind), dict) and raw[kind]})
    if not keyed:
        return _upload_rule(raw, base, "upload")
    out: dict[str, Any] = {"byKind": {kind: _upload_rule(sub, base, f"upload.{kind}")
                                     for kind, sub in keyed.items()}}
    fallback = raw.get("default")
    if isinstance(fallback, dict) and fallback:
        out["default"] = _upload_rule(fallback, base, "upload.default")
    return out


def _submit_spec(raw: Any, base: str, where: str) -> dict[str, Any]:
    """一段提交声明 → 可执行形状。

    主路径（`submit`）与「带素材时走另一套」的覆盖（`submit.whenRefs`）共用这一个
    校验器：路径同源、头里不许出现密钥、bodyMode / refsMode 只认词表里的值。
    """
    raw = raw if isinstance(raw, dict) else {}
    method = str(raw.get("method") or "POST").upper()
    if method not in VALID_METHODS:
        raise ProtocolError(f"{where}.method 只能是 {'/'.join(VALID_METHODS)}")
    path_mode = str(raw.get("pathMode") or "append").lower()
    if path_mode not in VALID_PATH_MODES:
        raise ProtocolError(f"{where}.pathMode 只能是 append 或 origin")
    body_mode = str(raw.get("bodyMode") or "json").lower()
    if body_mode not in VALID_BODY_MODES:
        raise ProtocolError(f"{where}.bodyMode 只能是 {' / '.join(VALID_BODY_MODES)}")
    refs_mode = str(raw.get("refsMode") or "url").lower()
    if refs_mode not in VALID_REF_MODES:
        raise ProtocolError(f"{where}.refsMode 只能是 {' / '.join(VALID_REF_MODES)}")
    return {
        "method": method,
        "path": _check_path(raw.get("path"), path_mode, base, where),
        "pathMode": path_mode,
        "headers": _check_headers(raw.get("headers"), where),
        "body": raw.get("body") if isinstance(raw.get("body"), dict) else {},
        "bodyMode": body_mode,
        "refsMode": refs_mode,
    }


def validate(protocol: Any, base: str = "") -> dict[str, Any]:
    """把协议收敛成可执行形状；任何一条红线不满足就抛 ProtocolError。"""
    proto = upgrade(protocol)
    submit = proto.get("submit") if isinstance(proto.get("submit"), dict) else {}
    submit_clean = _submit_spec(submit, base, "submit")
    # 带素材时换一套提交（`whenRefs`）：文生图与改图同源不同端点、字段也不一样，
    # 又必须让用户只挑一个型号（两个型号＝又一次「选错就白花钱」）。这是声明，
    # 不是分支：没写 `whenRefs` 的协议行为完全不变。
    if isinstance(submit.get("whenRefs"), dict) and submit["whenRefs"]:
        submit_clean["whenRefs"] = _submit_spec(submit["whenRefs"], base,
                                                "submit.whenRefs")

    # 可选的报价块：有的厂商在提交路径后面挂一个 `/estimate`，用**同一份请求体**
    # 免费问一次价（不建任务、不预扣）。这不是某一家写死的约定，而是数据声明：
    # 没写 price 就完全不走这条（既有厂商零改动），写了才在「预估」里真问一次。
    price_clean: dict[str, Any] = {}
    price = proto.get("price") if isinstance(proto.get("price"), dict) else None
    if price:
        price_mode = str(price.get("pathMode") or submit_clean["pathMode"]).lower()
        if price_mode not in VALID_PATH_MODES:
            raise ProtocolError("price.pathMode 只能是 append 或 origin")
        price_method = str(price.get("method") or "POST").upper()
        if price_method not in VALID_METHODS:
            raise ProtocolError(f"price.method 只能是 {'/'.join(VALID_METHODS)}")
        mapping = price.get("response") if isinstance(price.get("response"), dict) else {}
        price_clean = {
            "method": price_method,
            "path": _check_path(price.get("path"), price_mode, base, "price"),
            "pathMode": price_mode,
            "headers": _check_headers(price.get("headers"), "price"),
            # 报价体默认复用提交体；成交接口与报价接口字段形状不同的（提交放顶层
            # `seconds`、报价要 `metadata.seconds` 这种）就在数据里单独声明一份。
            "body": price.get("body") if isinstance(price.get("body"), dict) else {},
            "response": {key: str(mapping.get(key) or default)
                         for key, default in DEFAULT_PRICE_MAP.items()},
        }

    response = proto.get("response") if isinstance(proto.get("response"), dict) else {}
    mode = str(response.get("mode") or "sync").lower()
    if mode not in VALID_MODES:
        raise ProtocolError("response.mode 只能是 sync / async / text")
    response_clean: dict[str, Any] = {
        "mode": mode,
        "urls": str(response.get("urls") or ""),
        "taskId": str(response.get("taskId") or ""),
        "text": str(response.get("text") or ""),
        "error": str(response.get("error") or ""),
        "usage": str(response.get("usage") or ""),
        "balance": str(response.get("balance") or ""),
        "fileId": str(response.get("fileId") or ""),
    }
    if mode == "async":
        if not response_clean["taskId"]:
            raise ProtocolError("异步协议必须声明 response.taskId（任务号在响应里的路径）")
        status = response.get("status") if isinstance(response.get("status"), dict) else {}
        response_clean["status"] = {
            "path": str(status.get("path") or "data.status"),
            "success": [str(x) for x in (status.get("success") or ["succeeded", "success"])],
            "pending": [str(x) for x in (status.get("pending") or ["pending", "queued", "running", "processing"])],
            "failed": [str(x) for x in (status.get("failed") or ["failed", "error", "canceled"])],
        }
    elif mode == "sync" and not response_clean["urls"]:
        raise ProtocolError("同步协议必须声明 response.urls（产物地址在响应里的路径）")
    elif mode == "text":
        # 文本返回（对话 / 改写类）：产物就是正文，不需要 urls。
        # 只有这一种协议允许进对话，判定在 `provider_policies.chat_allowed`。
        if not response_clean["text"]:
            response_clean["text"] = "data.choices[0].message.content"

    poll_clean: dict[str, Any] = {}
    if mode == "async":
        poll = proto.get("poll") if isinstance(proto.get("poll"), dict) else {}
        poll_mode = str(poll.get("pathMode") or "append").lower()
        if poll_mode not in VALID_PATH_MODES:
            raise ProtocolError("poll.pathMode 只能是 append 或 origin")
        retry = poll.get("retryStatuses")
        statuses = [int(x) for x in (retry if isinstance(retry, list) else [429, 500, 502, 503, 504])
                    if str(x).isdigit()]
        poll_clean = {
            "method": str(poll.get("method") or "GET").upper(),
            "path": _check_path(poll.get("path") or "/tasks/{{task_id}}", poll_mode, base, "poll"),
            "pathMode": poll_mode,
            "headers": _check_headers(poll.get("headers"), "poll"),
            "interval": _number(poll, "interval", 0.5, 30.0, 3.0),
            "backoff": _number(poll, "backoff", 1.0, 3.0, 1.5),
            "maxInterval": _number(poll, "maxInterval", 1.0, 60.0, 15.0),
            "maxWait": _number(poll, "maxWait", 10.0, 7200.0, 600.0),
            "maxRetries": int(_number(poll, "maxRetries", 0, 10, 4)),
            "retryStatuses": statuses or [429, 500, 502, 503, 504],
        }
        if poll_clean["method"] not in VALID_METHODS:
            raise ProtocolError(f"poll.method 只能是 {'/'.join(VALID_METHODS)}")
        if "{{task_id}}" not in poll_clean["path"]:
            raise ProtocolError("poll.path 必须包含 {{task_id}}（否则每次都在查同一个固定地址）")

    upload_clean = _upload_spec(proto.get("upload"), base)
    download_clean = _sidecar(proto.get("download"), base, "download")
    if download_clean:
        # download 两种形态：binary=端点直接回成片字节；json-url=先打一个
        # retrieve 端点拿 JSON 里的临时下载链接（MiniMax 海螺 v1 就是这样：
        # 轮询只给 file_id，download_url 要再查一次，1 小时过期）。
        dl_mode = str((proto.get("download") or {}).get("mode") or "binary").lower()
        if dl_mode not in ("binary", "json-url"):
            raise ProtocolError("download.mode 只能是 binary 或 json-url")
        download_clean["mode"] = dl_mode
        download_clean["urls"] = str((proto.get("download") or {}).get("urls") or "")
        if dl_mode == "json-url" and not download_clean["urls"]:
            raise ProtocolError("download.mode=json-url 必须声明 download.urls（下载链接在响应里的路径）")
        _scan_secret_placeholders(download_clean["path"], "download.path")

    _scan_secret_placeholders(submit_clean["body"], "submit.body")
    _check_each(submit_clean["body"], "submit.body")
    _scan_secret_placeholders(submit_clean["headers"], "submit.headers")
    _scan_secret_placeholders(submit_clean["path"], "submit.path")
    alt = submit_clean.get("whenRefs") or {}
    if alt:
        _scan_secret_placeholders(alt["body"], "submit.whenRefs.body")
        _check_each(alt["body"], "submit.whenRefs.body")
        _scan_secret_placeholders(alt["headers"], "submit.whenRefs.headers")
        _scan_secret_placeholders(alt["path"], "submit.whenRefs.path")
    if poll_clean:
        _scan_secret_placeholders(poll_clean["path"], "poll.path")
        _scan_secret_placeholders(poll_clean["headers"], "poll.headers")
    if price_clean:
        _scan_secret_placeholders(price_clean["path"], "price.path")
        _scan_secret_placeholders(price_clean["headers"], "price.headers")
        _check_each(price_clean["body"], "price.body")

    out: dict[str, Any] = {"version": VERSION, "submit": submit_clean,
                           "response": response_clean}
    if price_clean:
        out["price"] = price_clean
    if poll_clean:
        out["poll"] = poll_clean
    if upload_clean:
        out["upload"] = upload_clean
    if download_clean:
        out["download"] = download_clean
    return out


# --------------------------------------------------------------------- 渲染

def _lookup(ctx: dict[str, Any], path: str) -> Any:
    cur: Any = ctx
    for part in [p for p in str(path or "").split(".") if p]:
        if isinstance(cur, dict):
            cur = cur.get(part)
        elif isinstance(cur, list) and part.isdigit() and int(part) < len(cur):
            cur = cur[int(part)]
        else:
            return None
    return cur


def _whole(text: str) -> Optional[str]:
    """整串只有一个占位符时返回变量名，否则 None。"""
    raw = str(text or "")
    if not raw.strip().startswith("{{") or not raw.strip().endswith("}}"):
        return None
    inner = _placeholders(raw)
    if len(inner) != 1:
        return None
    stripped = raw.strip()
    return inner[0] if stripped == "{{" + inner[0] + "}}" or stripped == "{{ " + inner[0] + " }}" else None


def _each_rows(node: dict[str, Any], ctx: dict[str, Any]) -> list[Any]:
    """``$each`` 的取值：素材数组 → 有效元素列表（空值丢掉，``$limit`` 截断）。"""
    source = _lookup(ctx, str(node.get(EACH_KEY) or "").strip())
    if isinstance(source, list):
        rows = source
    elif source in (None, ""):
        rows = []
    else:
        rows = [source]
    rows = [item for item in rows if item not in (None, "")]
    try:
        limit = int(node.get(LIMIT_KEY) or 0)
    except (TypeError, ValueError):
        limit = 0
    return rows[:limit] if limit > 0 else rows


def _render_each(node: dict[str, Any], ctx: dict[str, Any]) -> list[Any]:
    """数组元素模板：把一个素材数组展开成 N 个对象。

    为什么需要它：有的厂商的提交体不是「扁平素材数组」，而是结构化对象数组——
    参考图要写成 ``{"type":"image_url","image_url":{"url":…},"role":"first_frame"}``。
    只用 ``{{refs.images}}`` 只能落成一个字符串数组，形状对不上，上游直接 400。

    声明方式（写在 body 的数组里）::

        "content": [
          {"type": "text", "text": "{{prompt}}"},
          {"$each": "refs.images", "$limit": 1,
           "$as": {"type": "image_url", "image_url": {"url": "{{item}}"},
                   "role": "first_frame"}}
        ]

    源数组为空时整个元素消失，数组自然退化成「只有文本」——同一份模板因此同时
    覆盖文生视频与图生视频，不需要按模式分成两份契约。
    """
    tpl = node.get(AS_KEY)
    out: list[Any] = []
    for item in _each_rows(node, ctx):
        rendered = render(tpl, {**ctx, "item": item})
        if rendered is OMIT:
            continue
        out.append(rendered)
    return out


def render(node: Any, ctx: dict[str, Any]) -> Any:
    """按模板渲染。**任何占位符取不到值，整个字段省略**（返回 OMIT）。

    这就是「一份模板适配不支持某参数的厂商」的做法：厂商 A 没有 `duration`，
    用户不填，`{"duration": "{{params.duration}}"}` 整个键消失，A 收到的 body
    里根本没有该字段——比发 `null` 或 `0` 安全得多（严格校验的 API 会拒 null）。

    混合串同理：`"size": "{{params.width}}x{{params.height}}"` 在 height 缺失时
    **整段省略**，而不是拼成 `"1024x"`。后者会被厂商当成非法尺寸拒掉，报错信息
    还只指向 size 字段，用户根本想不到是自己没填 height。
    """
    if isinstance(node, dict):
        out: dict[str, Any] = {}
        for key, value in node.items():
            rendered = render(value, ctx)
            if rendered is OMIT:
                continue
            out[str(key)] = rendered
        return out
    if isinstance(node, list):
        items = []
        had_each = False
        for value in node:
            # `$each` 在数组里是「展开」而不是「一个元素」：一个源素材一项对象。
            if isinstance(value, dict) and EACH_KEY in value:
                had_each = True
                items.extend(_render_each(value, ctx))
                continue
            rendered = render(value, ctx)
            if rendered is OMIT:
                continue
            items.append(rendered)
        # 空数组在很多接口里也不合法（"reference_images": [] 会被拒），一并省掉。
        # 只对「整段都由 $each 组成、素材又一条都没挂」的情况省：静态元素在，
        # 说明这段数组本来就是请求的一部分，不能被素材数量影响。
        if had_each and not items:
            return OMIT
        return items
    if not isinstance(node, str):
        return node
    tokens = _placeholders(node)
    for token in tokens:
        value = _lookup(ctx, token)
        if value is None or value == "":
            return OMIT
    whole = _whole(node)
    if whole is not None:
        value = _lookup(ctx, whole)
        if isinstance(value, list):
            # 数组占位必须落成 JSON 数组。字符串化后上游收到的是「一个元素，里面
            # 塞了整串 JSON」，`image_urls` / `images` 这类字段直接 400。
            # 空数组同样整段省略：`"audio_urls": []` 会被严格校验的接口拒掉
            # （文档明说「用不到的字段不传，别传空」）。
            return list(value) if value else OMIT
        if isinstance(value, dict):
            return json.dumps(value, ensure_ascii=False)
        return value
    out = node
    for token in tokens:
        value = _lookup(ctx, token)
        out = out.replace("{{" + token + "}}", str(value))
    return out


_PIXEL_SIZE = re.compile(r"^\s*(\d{2,5})\s*[x×]\s*(\d{2,5})\s*$", re.I)
_TIER_WORDS = ("1k", "2k", "4k")
# 画布递上来的画幅是全局枚举全文（`16:9 (Widescreen)` / `9:16 (Portrait Widescreen)`），
# 上游只认短写法；括号里那截是给人看的，发出去就是 400。
_PAREN_TAIL = re.compile(r"\s*[（(][^()（）]*[)）]\s*$")


def normalize_aspect(value: Any) -> str:
    """画幅 → 上游认的写法：剥掉中文/英文括注，像素值化成最简比例。

    `16:9 (Widescreen)` → `16:9`；`1536x1024` → `3:2`；`自动` / `auto` → `auto`。
    认不出的一律原样返回——宁可让上游报错并显示原值，也不要在这里猜成别的画幅。
    """
    text = str(value if value is not None else "").strip()
    if not text:
        return ""
    text = _PAREN_TAIL.sub("", text).strip()
    pixel = _PIXEL_SIZE.match(text)
    if pixel:
        return _aspect_text(int(pixel.group(1)), int(pixel.group(2)))
    if text.lower() in ("auto", "自动"):
        return "auto"
    return text


def _native_aspects(out: dict[str, Any], declared: dict[str, Any]) -> None:
    """只归一**声明过的比例键**里的值。

    不碰 `size`：A2A Fans 这类站点的 `size` 就要像素值（`send: pixels`），
    把 `1536x1024` 化成 `3:2` 反而是另一类 400。
    """
    for key in ("aspect_ratio", "ratio"):
        if key in out and key in declared:
            clean = normalize_aspect(out.get(key))
            if clean:
                out[key] = clean


def native_values(model: dict[str, Any], values: dict[str, Any]) -> dict[str, Any]:
    """界面尺寸 → 上游认的写法。

    目录里的 resolution 是「比例 × 档位」对应的像素值（`1536x864`），方便用户按
    形状挑；但有的站点（zzai 的 zhenzhen / seedream 系）只认计费档 `1k/2k/4k`，
    直接发像素值会被 400 拒掉。模型声明 `params.resolution.send = "tier"` 时，
    这里按用户真正选中的那一档换成档位，并把比例一并补进 ratio；
    自定义宽高则按像素数就近落到声明过的档位。

    比例本身也要归一（`16:9 (Widescreen)` → `16:9`）：画布的画幅下拉给的是全局
    枚举全文，原样发出去就是 `size must be auto or a supported aspect ratio`。
    这是唯一出口——预览与执行都走这里，别让每个调用方各自记得剥括号。
    """
    out = dict(values or {})
    declared = (model or {}).get("params") or {}
    _native_aspects(out, declared)
    decl = declared.get("resolution") or {}
    if str(decl.get("send") or "").strip().lower() != "tier":
        return out
    options = [item for item in (decl.get("options") or [])
               if isinstance(item, dict) and item.get("tier")]
    value = str(out.get("resolution") or "").strip()
    # 没显式选过也要发一个合法档位：画布虚拟尺寸卡的值写在 `customParams`，
    # 模型刚切过来 / 老画布没选过时它是空的，而这类上游（zzai）强制要 resolution，
    # 整个字段省掉照样回 400「must be one of: 1k, 2k, 4k」。
    # 默认值只认目录声明，前端估的价也是按这份默认值算的，两条链不能分叉。
    if not value:
        value = str(decl.get("default") or "").strip()
        if value:
            out["resolution"] = value
    if not options or not value:
        return out
    hit = next((item for item in options
                if str(item.get("value") or "") == value), None)
    custom = hit is None
    if custom:
        # 有的调用方直接存了档位词（`4K` / `1K`）：上游只认小写，
        # 这里统一大小写，别因为一个字母被 400 拒掉。
        word = value.lower()
        if word in _TIER_WORDS:
            out["resolution"] = word
            return out
        pixel = _PIXEL_SIZE.match(value)
        if not pixel:
            return out
        width, height = int(pixel.group(1)), int(pixel.group(2))
        megapixels = width * height / 1_000_000
        aspect = _aspect_text(width, height)
        same = [item for item in options
                if str(item.get("aspect_value") or "") == aspect]
        hit = min(same or options,
                  key=lambda item: abs(float(item.get("mp") or 0) - megapixels))
    tier = str(hit.get("tier") or "").strip()
    if tier:
        out["resolution"] = tier.lower()
    # 自定义宽高的比例往往不在档位表里：宁可交给上游按提示词推断，
    # 也不要把一个对不上的比例（1234×1000 被写成 9:16）硬塞过去。
    aspect = "" if custom else str(hit.get("aspect_value") or "").strip()
    # 补的是**声明里的那个键**：标准名是 `aspect_ratio`，老数据是 `ratio`。
    # 只声明了 `resolution` 的契约（`send=tier` 的虚拟尺寸）没有比例参数，这时仍按
    # 老口径派生 `ratio`——请求体里就是用它（`param_audit` 把这种情况算作「派生」）。
    ratio_key = "aspect_ratio" if "aspect_ratio" in declared else "ratio"
    if aspect and not str(out.get(ratio_key) or "").strip():
        out[ratio_key] = aspect
    return out


def _aspect_text(width: int, height: int) -> str:
    from math import gcd

    divisor = gcd(width, height) or 1
    return "%d:%d" % (width // divisor, height // divisor)


_TRUE_WORDS = ("true", "1", "yes", "on")
_FALSE_WORDS = ("false", "0", "no", "off")


def _coerce_params(model: dict[str, Any], values: dict[str, Any]) -> dict[str, Any]:
    """按参数声明把值归一成上游要的类型。

    为什么必须做：参数值从下拉框与输入框回来一定是字符串，而严格按 JSON Schema
    校验的接口（`duration` / `seed` 是 integer、`watermark` 是 boolean）收到
    `"5"` / `"true"` 会直接 400，报错还只指向字段本身——用户看不出是类型问题。

    `text` 声明一律不动：有的厂商恰好要求「时长是字符串」，那条路是 §13.4 已经
    钉过的口径（声明成 text 就不许被转成数字）。
    """
    out = dict(values or {})
    for key, decl in ((model or {}).get("params") or {}).items():
        if key not in out or not isinstance(decl, dict):
            continue
        kind = str(decl.get("type") or "").lower()
        raw = out[key]
        if raw in (None, "") or isinstance(raw, (bool, int, float)):
            continue
        if kind in ("int", "number"):
            try:
                number = float(str(raw).strip())
            except (TypeError, ValueError):
                continue
            if number != number:  # NaN
                continue
            out[key] = int(number) if kind == "int" else number
        elif kind == "bool":
            text = str(raw).strip().lower()
            if text in _TRUE_WORDS:
                out[key] = True
            elif text in _FALSE_WORDS:
                out[key] = False
    return out


def _normalized_ctx(model: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    """提交前唯一的参数归一入口：默认值 / 档位 / 类型 / 同义键都在这里收口。

    预览的「哪些字段没发」提示必须拿归一后的上下文算，否则会出现请求体里
    明明带着 `resolution: 1k`，提示却说它没发的自相矛盾。
    """
    return {**(ctx or {}), "params": param_std.alias_values(_coerce_params(
        model, native_values(model, (ctx or {}).get("params") or {})))}


def _omitted_paths(node: Any, ctx: dict[str, Any], path: str = "") -> list[str]:
    """列出「因为取不到值，实际会被整段省略」的字段路径。

    **预览必须用真 `render()` 渲染**，不能另写一套"把省略标出来"的渲染：
    那样渲染出来的 body 里会出现 `"size": "⟨省略⟩"` 这种值，而生产时这个字段
    根本不存在。用户照着预览去核对字段，核对的是一个不存在的请求。
    所以这里只做「事后统计」：渲染照旧走生产函数，省略了什么单独列出来。
    """
    out: list[str] = []
    if isinstance(node, dict):
        if EACH_KEY in node:
            # 源素材为空 → 这一段整体不会出现。预览要能说清是「没挂参考图」，
            # 而不是让用户盯着缺失的数组元素猜。
            if not _each_rows(node, ctx):
                out.append(f"{path}.{EACH_KEY}" if path else EACH_KEY)
            return out
        for key, value in node.items():
            out.extend(_omitted_paths(value, ctx, f"{path}.{key}" if path else str(key)))
        return out
    if isinstance(node, list):
        for index, value in enumerate(node):
            out.extend(_omitted_paths(value, ctx, f"{path}[{index}]"))
        return out
    if not isinstance(node, str):
        return out
    whole = _whole(node)
    if whole is not None:
        value = _lookup(ctx, whole)
        if value is None or value == "":
            out.append(path)
        return out
    for token in _placeholders(node):
        value = _lookup(ctx, token)
        if value is None or value == "":
            out.append(path)
            break
    return out


# --------------------------------------------------------------------- 组装

def _join(base: str, path: str, path_mode: str) -> str:
    if path_mode == "origin":
        return str(path)
    base = str(base or "").rstrip("/")
    if not base:
        raise ProtocolError("provider.base 还没填")
    return base + str(path)


def _jwt_aksk(key: str) -> str:
    """AK/SK → HS256 JWT（可灵 Kling 官方鉴权）。

    Key 字段填 ``AK:SK`` 一串（向导只有一个 Key 输入框，拆成两个字段要动
    全链路存储；冒号分隔与 Basic 凭据同口径，用户也熟悉）。iss=AK，
    exp 30 分钟、nbf 提前 5 秒容忍时钟偏差——与官方文档一致。
    格式不对时抛人话错误，不把 SK 拼进任何日志。
    """
    ak, sep, sk = str(key or "").partition(":")
    ak, sk = ak.strip(), sk.strip()
    if not sep or not ak or not sk:
        raise ProtocolError("这个厂商要用 Access Key + Secret Key 签 JWT："
                            "Key 字段请填成 AK:SK（冒号分隔），在厂商开放平台创建 AK/SK 后复制")
    def b64(raw: bytes) -> str:
        return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")
    now = int(time.time())
    head = b64(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode())
    body = b64(json.dumps({"iss": ak, "exp": now + 1800, "nbf": now - 5},
                          separators=(",", ":")).encode())
    sig = b64(hmac.new(sk.encode(), f"{head}.{body}".encode(), hashlib.sha256).digest())
    return f"{head}.{body}.{sig}"


def _auth_headers(provider: dict[str, Any], key: str) -> dict[str, str]:
    auth = (provider or {}).get("auth") or {}
    mode = str(auth.get("mode") or "header").lower()
    if not key or mode == "none":
        return {}
    if mode == "jwt-aksk":
        return {"Authorization": "Bearer " + _jwt_aksk(key)}
    if mode == "header":
        header = str(auth.get("header") or "Authorization")
        return {header: str(auth.get("prefix") or "") + key}
    return {}


def _auth_query(provider: dict[str, Any], key: str) -> dict[str, str]:
    auth = (provider or {}).get("auth") or {}
    if not key or str(auth.get("mode") or "").lower() != "query":
        return {}
    return {str(auth.get("query") or "api_key"): key}


def _refs_present(refs: Any) -> bool:
    """这次是否真带了素材（图/视频/音频任一）。空列表、空串都不算。"""
    if not isinstance(refs, dict):
        return False
    return any(str(x).strip() for kind in REF_KINDS for x in (refs.get(kind) or []))


def _pick_submit(submit: dict[str, Any], refs: Any) -> dict[str, Any]:
    """按「这次有没有带素材」选提交声明：带了就用 `whenRefs` 覆盖主路径。

    为什么不做成两个型号：文生图与改图同源不同端点、字段也不同，但用户只该挑一次
    型号。分成两个卡片时，「选错型号」和「参考图被悄悄丢掉」是同一件事的两种表现。
    """
    alt = submit.get("whenRefs") or {}
    return alt if alt and _refs_present(refs) else submit


def _data_url(path) -> str:
    """本地图片 → `data:<mime>;base64,…`，先走一遍上传用的压缩。"""
    from . import media
    packed = _pack_image(path)
    if packed:
        _, data, ctype = packed
    else:
        size = path.stat().st_size
        if size > INLINE_MAX_BYTES:
            raise ProtocolError(
                f"参考图 {path.name} 有 {size // 1024 // 1024}MB，超过内联上限 "
                f"{INLINE_MAX_BYTES // 1024 // 1024}MB：先缩一下再生成"
                "（这个型号没有素材上传端点，图只能塞进请求体）")
        data = path.read_bytes()
        ctype = media.content_type_for(path)
    return "data:%s;base64,%s" % (ctype, base64.b64encode(data).decode("ascii"))


def _inline_refs(ctx: dict[str, Any], mode: str) -> dict[str, Any]:
    """把本地参考图内联成 data URL（`submit.refsMode = base64`）。

    已经是 http(s) / data: 的引用原样保留。视频、音频没法内联（体积和语义都不对），
    本地路径直接说清楚——发一个本机路径过去，上游只会回「下载失败」这种看不懂的错。
    """
    if str(mode or "").lower() != "base64":
        return ctx
    refs = ctx.get("refs")
    if not isinstance(refs, dict):
        return ctx
    from . import media
    out: dict[str, Any] = {}
    for kind in REF_KINDS:
        items = [str(x).strip() for x in (refs.get(kind) or []) if str(x).strip()]
        if not items:
            out[kind] = []
            continue
        if kind != "images":
            local = [x for x in items if not x.startswith(("http://", "https://", "data:"))]
            if local:
                label = "视频" if kind == "videos" else "音频"
                raise ProtocolError(
                    f"这个型号只收图片参考素材（本地{label}没法塞进请求体）："
                    f"去掉这一类素材，或改填公网链接再生成")
            out[kind] = items
            continue
        links: list[str] = []
        for ref in items:
            if ref.startswith(("http://", "https://", "data:")):
                links.append(ref)
                continue
            path = media.resolve_ref(ref)
            if path is None:
                raise ProtocolError(
                    f"参考素材 {ref} 在本地找不到文件。它可能已被删除，或只存在于浏览器"
                    "缓存里——重新上传一次再生成")
            links.append(_data_url(path))
        out[kind] = links
    return {**ctx, "refs": out}


def build(provider: dict[str, Any], model: dict[str, Any], ctx: dict[str, Any],
          key: str = "") -> dict[str, Any]:
    """把协议渲染成一次可发的请求。不发网络，纯计算（预览与实际执行共用）。"""
    base = str((provider or {}).get("base") or "")
    proto = validate((model or {}).get("protocol") or {}, base)
    # 目录里的 resolution 是「比例 × 档位」算出的像素值；有的站点只认计费档
    # （1k/2k/4k）。在渲染前换回它要的写法，预览与生产同源。
    # `alias_values` 兜的是「模板与声明来自不同年份快照」：老快照写
    # `{{params.seconds}}`、新声明只认 `duration`，不补同义键就是静默少字段。
    ctx = _normalized_ctx(model, ctx)
    # 带素材与不带素材可能是两个端点（文生图 / 改图），先定哪一套，再决定素材
    # 怎么交出去（链接还是 base64）
    submit = _pick_submit(proto["submit"], ctx.get("refs"))
    ctx = _inline_refs(ctx, submit.get("refsMode"))
    url = _join(base, submit["path"], submit["pathMode"])
    headers = dict(submit["headers"])
    headers.update(_auth_headers(provider, key))
    body = render(submit["body"], ctx)
    if body is OMIT:
        body = {}
    params: dict[str, str] = dict(_auth_query(provider, key))
    if submit["method"] == "GET":
        # GET 没有 body：渲染出来的字段一律转 query，否则用户填了也发不出去
        for k, v in (body or {}).items():
            params[str(k)] = json.dumps(v, ensure_ascii=False) if isinstance(v, (dict, list)) else str(v)
        body = None
    mode = submit["bodyMode"]
    if body is not None and mode == "form":
        payload = body
        body = None
        return {"url": url, "method": submit["method"], "headers": headers,
                "params": params, "json": None, "data": _flatten_form(payload),
                "protocol": proto}
    return {"url": url, "method": submit["method"], "headers": headers,
            "params": params, "json": body, "data": None, "protocol": proto}


def _flatten_form(payload: Any) -> dict[str, str]:
    out: dict[str, str] = {}
    for key, value in (payload or {}).items():
        out[str(key)] = json.dumps(value, ensure_ascii=False) if isinstance(value, (dict, list)) else str(value)
    return out


def preview(provider: dict[str, Any], model: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    """零网络本地试跑：不发请求，跑生产同一套渲染，让用户先看清楚要发什么。

    Key 固定显示成掩码——预览的用途是检查「地址对不对、字段有没有漏」，
    不是核对 Key。
    """
    row = dict(provider or {})
    key = "********"
    try:
        request = build(row, model, ctx, key)
    except ProtocolError as exc:
        return {"ok": False, "reason": str(exc)}
    proto = request.pop("protocol")
    url = request["url"] + (("?" + urlencode(request["params"])) if request.get("params") else "")
    norm = _normalized_ctx(model, ctx)
    alt = _pick_submit((proto.get("submit") or {}), norm.get("refs"))
    omitted = _omitted_paths(alt.get("body") or {}, norm)
    return {
        "ok": True,
        # 与生产同源：body 直接用 build() 渲染好的那份，不二次加工
        "request": {"method": request["method"], "url": url,
                    "headers": request["headers"],
                    "json": request.get("json"),
                    "form": request.get("data")},
        "response": proto["response"],
        "poll": proto.get("poll") or {},
        "upload": proto.get("upload") or {},
        "download": proto.get("download") or {},
        "omitted": omitted,
        "notes": _preview_notes({**proto, "submit": alt}, ctx, omitted),
    }


def _preview_notes(proto: dict[str, Any], ctx: dict[str, Any],
                   omitted: Optional[list[str]] = None) -> list[str]:
    notes: list[str] = []
    if proto["response"]["mode"] == "async":
        poll = proto.get("poll") or {}
        notes.append(f"异步：提交后每 {poll.get('interval')}s 查一次，"
                     f"退避 ×{poll.get('backoff')}，最多 {poll.get('maxWait')}s")
        notes.append("提交阶段不重试（避免重复扣费），只有查询阶段按状态码重试")
    else:
        notes.append("同步：提交即拿结果，失败不重试")
    if proto.get("upload"):
        notes.append("参考素材（图/视频/音频）会先传到 upload 端点换成公网链接，"
                     "再随提交体发出（本地 /assets 路径上游取不到）")
    elif (proto.get("submit") or {}).get("refsMode") == "base64":
        notes.append("参考图会先压到长边 2048 再内联成 base64 放进请求体"
                     "（这个端点没有素材上传接口，只收 base64 / 公网链接）")
    if proto.get("download"):
        notes.append("成片按任务号从 download 端点下载后落本地资产库"
                     "（这类接口的响应里没有直链）")
    if omitted:
        notes.append("以下字段因为变量没有值，实际不会发出去（不是发空值）："
                     + "、".join(omitted))
    missing = [k for k in ("prompt", "params") if _lookup(ctx, k) in (None, "")]
    if missing and not omitted:
        notes.append("以下变量这次没有值：" + "、".join(missing))
    return notes


# --------------------------------------------------------------------- 执行

def _client(url: str, timeout: float) -> httpx.Client:
    """回环地址绕开代理，其余按环境变量走。

    和 `agent_providers.openai_http` 同一口径：国内网络访问境外 API 基本都要代理，
    但 `127.0.0.1:11434` 这种本地服务被送去代理就会「连得上但永远没数据」。

    `write` 与本次的 `read` 同档（下限 connect 档），**不要再写成只带 read 的形式**：
    httpx 会把没指定的 write 退回 connect 的 10s，长 body（参考素材上传）就是被这
    10s 判死的，报 `WriteTimeout`，现象看着像「执行端没启动」。
    """
    limits = httpx.Timeout(CONNECT_TIMEOUT, read=timeout,
                           write=max(timeout, CONNECT_TIMEOUT),
                           pool=CONNECT_TIMEOUT)
    # 代理显式解析（proxy_env）：trust_env=True 解析 NO_PROXY 的 [::1] 会崩
    return httpx.Client(timeout=limits, follow_redirects=False,
                        **proxy_env.httpx_kwargs(url))


def _transport_reason(exc: Exception) -> str:
    """把 httpx 的异常名翻成人话。

    `ProxyError` 尤其要先说清楚：这台机器常见 `HTTP_PROXY` 指向本地代理，
    代理挂了之后所有「测试连接」都会失败，现象看着像厂商地址填错了。
    提示里不写具体代理地址（它来自环境变量，不该出现在界面和日志里）。
    """
    name = type(exc).__name__
    if "proxy" in name.lower():
        return ("代理连接失败：本机设了 HTTP_PROXY / HTTPS_PROXY，但代理到不了这个地址。"
                "修好代理，或给目标域名配 NO_PROXY 后重试")
    message = str(exc).strip()
    return f"请求失败：{name}" + (f"（{message[:120]}）" if message else "")


def _send(request: dict[str, Any], timeout: float, key: str) -> tuple[int, str, str]:
    """发一次，返回 (status, text, content_type)。重定向在这里被判定，不交给 httpx。"""
    with _client(request["url"], timeout) as client:
        res = client.request(request["method"], request["url"],
                             params=request.get("params") or None,
                             json=request.get("json"),
                             data=request.get("data"),
                             headers=request["headers"])
        if res.is_redirect:
            target = urljoin(str(res.url), res.headers.get("location") or "")
            reason = http_guard.redirect_allowed(
                request["method"], str(res.url), target,
                has_custom_headers=bool(request["headers"]),
                has_query=bool(request.get("params")),
                has_body=bool(request.get("json") or request.get("data")),
                key=key)
            if reason:
                raise ProtocolError(reason)
            # 同源、GET/HEAD、无凭据无 query 无 body：可以跟一次
            follow = dict(request)
            follow["url"] = target
            with _client(target, timeout) as client2:
                res2 = client2.request(follow["method"], target, headers=follow["headers"])
                return res2.status_code, res2.text, res2.headers.get("content-type", "")
        return res.status_code, res.text, res.headers.get("content-type", "")


def _parse(text: str, key: str) -> Any:
    try:
        return json.loads(text) if text.strip() else {}
    except ValueError:
        raise ProtocolError(
            http_guard.scrub(f"上游返回的不是 JSON：{str(text)[:180]}", key)) from None


def _upload_refs(provider: dict[str, Any], proto: dict[str, Any], ctx: dict[str, Any],
                 key: str = "") -> None:
    """把参考图换成上游能取到的公网链接，写回 ``ctx.refs``。

    很多厂商只收公网 https 链接：本地文件要么直接拒收，要么当成字符串读。协议
    里声明 ``upload`` 段就表示「先传给我，我再给你链接」——这里按声明逐张传，
    把返回的链接写回 ``refs.images``，提交体里的 ``{{refs.images}}`` 自然拿到新值。

    已经是 http(s) 的引用原样保留：用户可能本来就在填公网图，重复上传既慢又多
    占一份对方存储。

    端点有两种来源：`upload` 写成扁平规则时三类素材共用一个端点（这类中转站的
    素材接口按文件内容判类型），写成 ``{"images": …, "videos": …}`` 时按种类各走
    各的。分种类时只处理声明过的那几类，没声明的一类原样发出。
    """
    spec = proto.get("upload") or {}
    refs = ctx.get("refs") if isinstance(ctx.get("refs"), dict) else {}
    if not spec:
        return
    by_kind = spec.get("byKind") if isinstance(spec.get("byKind"), dict) else {}
    fallback = spec.get("default") if isinstance(spec.get("default"), dict) else spec
    plan = [(kind, by_kind.get(kind) or fallback) for kind in REF_KINDS]
    plan = [(kind, rule) for kind, rule in plan if isinstance(rule, dict) and rule.get("path")]
    for kind, rule in plan:
        _upload_kind(provider, rule, kind, refs, key)
    ctx["refs"] = refs


def _pack_image(path) -> Optional[tuple[str, bytes, str]]:
    """图像参考素材压一版：返回 (文件名, 字节, content-type)，不该压时给 None。

    为什么压：参考图多半是画布产物原图（本机实测就有 20–38MB 的 4K PNG），而上传
    端点常在境外中转站。这么大的 body 只要链路停顿 10s 就是一次 `WriteTimeout`，
    整条任务当场判死；而 i2v 只拿它当首帧，长边 2048 + JPEG q90 通常落到 200–600KB，
    肉眼没区别。压完不比原图小就退回原图——不为了「压缩」反而变大。
    """
    try:
        from PIL import Image  # 只有上传链路用得到，模块级导入会拖慢启动
    except ImportError:  # 没装 Pillow（精简安装）：原图直传，不阻断生成
        return None
    try:
        original = path.stat().st_size
        with Image.open(path) as img:
            # 动图（多帧）压成单帧会丢掉参考里的动作信息，这类原样传
            if int(getattr(img, "n_frames", 1) or 1) > 1:
                return None
            # 只认画布会产出的几种静帧；其余（TIFF / PSD / 图标…）原样传，
            # 转码可能改变对方识别到的东西
            if str(img.format or "").upper() not in ("PNG", "JPEG", "WEBP", "BMP"):
                return None
            width, height = img.size
            if max(width, height) <= UPLOAD_MAX_EDGE and original <= UPLOAD_SHRINK_BYTES:
                return None
            img.load()
            scale = UPLOAD_MAX_EDGE / max(width, height)
            if scale < 1:
                img = img.resize((max(1, round(width * scale)), max(1, round(height * scale))),
                                 Image.LANCZOS)
            # 带透明通道的图退化成 JPEG 会出黑底，这类原样留 PNG
            keep_alpha = img.mode in ("RGBA", "LA", "P")
            out = io.BytesIO()
            if keep_alpha:
                img.convert("RGBA").save(out, "PNG", optimize=True)
                ext, ctype = ".png", "image/png"
            else:
                img.convert("RGB").save(out, "JPEG", quality=UPLOAD_JPEG_QUALITY, optimize=True)
                ext, ctype = ".jpg", "image/jpeg"
    except Exception:  # noqa: BLE001 - 解不开就按普通文件传，别为压缩毁掉生成
        return None
    data = out.getvalue()
    if len(data) >= original:
        return None
    return path.stem + ext, data, ctype


def _upload_source(path, kind: str) -> tuple[str, Any, str]:
    """上传体：(文件名, 可读流, content-type)。图像压一版，其余原样流式。"""
    if kind == "images":
        from . import media
        packed = _pack_image(path)
        if packed:
            name, data, ctype = packed
            return name, io.BytesIO(data), ctype
        return path.name, path.open("rb"), media.content_type_for(path)
    from . import media
    return path.name, path.open("rb"), media.content_type_for(path)


def _upload_one(url: str, headers: dict[str, str], rule: dict[str, Any], kind: str,
                path, key: str = "") -> str:
    """传一张素材并拿到上游链接；传输失败按退避重试。

    与 `submit()` 的「付费提交永不重试」不冲突：上传不生成、不扣费，重传同一个文件
    只是多一份副本。而它恰恰是最容易被「大 body + 境外链路」打断的一步——一次
    `WriteTimeout` 就把整条任务判死并不合理。次数固定 `UPLOAD_ATTEMPTS`，不上界面：
    这是链路策略，不是用户参数（同一份契约在别人机器上也该一样重试）。
    """
    attempts = UPLOAD_ATTEMPTS
    last = ""
    for attempt in range(1, attempts + 1):
        try:
            name, stream, ctype = _upload_source(path, kind)
            try:
                with _client(url, READ_TIMEOUT) as client:
                    resp = client.request(rule["method"], url, headers=headers,
                                          files={rule["field"]: (name, stream, ctype)})
            finally:
                stream.close()
        except httpx.HTTPError as exc:
            last = http_guard.scrub(_transport_reason(exc), key)
            if attempt < attempts:
                time.sleep(UPLOAD_BACKOFF * attempt)
                continue
            raise ProtocolError(f"{last}（参考素材已重试 {attempts} 次）") from None
        reason = http_guard.check_response(resp.status_code, resp.text,
                                           resp.headers.get("content-type", ""), key)
        if reason:
            if resp.status_code in (429, 500, 502, 503, 504) and attempt < attempts:
                last = reason
                time.sleep(UPLOAD_BACKOFF * attempt)
                continue
            raise ProtocolError(f"参考素材上传失败：{reason}")
        link = http_guard._walk(_parse(resp.text, key), rule["url"])
        if not str(link or "").strip():
            # 上传端点的返回结构各家不同（`{"url":…}` / `{"data":{"url":…}}`），
            # 光说「没找到」用户没法改配置。把响应片段带上（过脱敏），一眼能看出
            # upload.url 该写什么路径。
            hint = http_guard.scrub(str(resp.text or "")[:240], key)
            raise ProtocolError(
                f"参考素材上传后没拿到链接（按 {rule['url']} 解析）。响应片段：{hint}")
        return str(link).strip()
    raise ProtocolError(last or "参考素材上传失败")


def _upload_kind(provider: dict[str, Any], rule: dict[str, Any], kind: str,
                 refs: dict[str, Any], key: str = "") -> None:
    """把某一类参考素材（图/视频/音频）逐个换成上游链接，就地写回 ``refs[kind]``。"""
    items = [str(x) for x in (refs.get(kind) or []) if str(x).strip()]
    if not items:
        return
    from . import media  # 延迟导入：media 会拉 config，模块级导入没有收益

    base = str(provider.get("base") or "")
    url = _join(base, rule["path"], rule["pathMode"])
    headers = dict(rule["headers"])
    headers.update(_provider_static_headers(provider))
    headers.update(_auth_headers(provider, key))
    out: list[str] = []
    for ref in items:
        if ref.startswith(("http://", "https://")):
            out.append(ref)
            continue
        path = media.resolve_ref(ref)
        if path is None:
            raise ProtocolError(
                f"参考素材 {ref} 在本地找不到文件。它可能已被删除，或只存在于浏览器"
                "缓存里——重新上传一次再生成")
        out.append(_upload_one(url, headers, rule, kind, path, key))
    refs[kind] = out


def _download_content(provider: dict[str, Any], proto: dict[str, Any], task_id: str,
                      key: str = "") -> Optional[tuple[str, str]]:
    """任务完成但响应里没有地址时，按 ``download`` 段把内容拉下来落本地。

    这类接口（MiniMax / Seedance / Wan 系）的成片只能通过 content 端点取，响应
    JSON 里只有状态与进度。**带鉴权头直接下**，不走 `external_api.download`：
    那个函数不带 Key；跨域跳转时 httpx 会自动摘掉 Authorization，正好符合
    「临时下载地址不要再带凭据」的要求。
    """
    rule = proto.get("download") or {}
    if not rule:
        return None
    from . import media

    base = str(provider.get("base") or "")
    url = _join(base, str(rule["path"]).replace("{{task_id}}", str(task_id)),
                rule["pathMode"])
    headers = dict(rule["headers"])
    headers.update(_provider_static_headers(provider))
    headers.update(_auth_headers(provider, key))
    try:
        with _client(url, READ_TIMEOUT) as client:
            resp = client.get(url, headers=headers, follow_redirects=True)
    except httpx.HTTPError as exc:
        raise ProtocolError(http_guard.scrub(_transport_reason(exc), key)) from None
    if resp.status_code >= 400:
        raise ProtocolError(http_guard.scrub(
            f"下载成片失败：HTTP {resp.status_code} {resp.text[:160]}", key))
    ctype = resp.headers.get("content-type", "").lower()
    ext = ".mp4"
    if "audio" in ctype:
        ext = ".mp3"
    elif "image" in ctype:
        ext = ".png"
    name = f"ext_{int(time.time() * 1000)}_{abs(hash(url)) % 100000:05d}{ext}"
    target = media.media_path_for_save(name, "output")
    target.write_bytes(resp.content)
    if ext in media.VIDEO_EXTS:
        media.schedule_warm_video(target)
    return name, media.output_url(name, "output")


def _retrieve_urls(provider: dict[str, Any], proto: dict[str, Any],
                   file_id: str, key: str = "") -> list[str]:
    """download.mode=json-url：拿 file_id 打 retrieve 端点，取临时下载链接。"""
    rule = proto.get("download") or {}
    base = str(provider.get("base") or "")
    url = _join(base, str(rule["path"]).replace("{{file_id}}", str(file_id)),
                rule["pathMode"])
    headers = dict(rule.get("headers") or {})
    headers.update(_provider_static_headers(provider))
    headers.update(_auth_headers(provider, key))
    request = {"url": url, "method": str(rule.get("method") or "GET"),
               "headers": headers, "params": _auth_query(provider, key),
               "json": None, "data": None}
    status, text, ctype = _send(request, POLL_TIMEOUT, key)
    reason = http_guard.check_response(status, text, ctype, key)
    if reason:
        raise ProtocolError(reason)
    data = _parse(text, key)
    urls = _urls(data, rule.get("urls") or "")
    if not urls:
        raise ProtocolError("retrieve 响应里没找到下载链接（检查 download.urls 路径）")
    return urls


def submit(provider: dict[str, Any], model: dict[str, Any], ctx: dict[str, Any],
           key: str = "") -> dict[str, Any]:
    """提交一次。**失败不重试**——超时后重发可能生成两份、扣两次钱。"""
    request = build(provider, model, ctx, key)
    proto = request.pop("protocol")
    # 预览留痕：排「对方说参数不对」时，先看我们到底发了什么
    audit = {"method": request["method"], "url": request["url"],
             "headers": {k: http_guard.scrub(v, key) for k, v in request["headers"].items()},
             "body": http_guard.scrub(json.dumps(request.get("json") or request.get("data") or {},
                                                 ensure_ascii=False), key)[:1200]}
    try:
        status, text, ctype = _send(request, READ_TIMEOUT, key)
    except ProtocolError:
        raise
    except httpx.TimeoutException:
        raise ProtocolError(
            "提交超时（对方没在 120s 内响应）。**没有自动重试**：重发可能生成两份并重复扣费，"
            "请先到厂商后台确认有没有生成，再决定要不要手动重试") from None
    except httpx.ConnectError as exc:
        raise ProtocolError(http_guard.scrub(f"连不上 {request['url']}：{exc}", key)) from None
    except httpx.HTTPError as exc:
        raise ProtocolError(http_guard.scrub(_transport_reason(exc), key)) from None

    reason = http_guard.check_response(status, text, ctype, key)
    if reason:
        raise ProtocolError(reason)
    data = _parse(text, key)
    response = proto["response"]
    if response["mode"] == "text":
        value = http_guard._walk(data, response.get("text") or "")
        return {"mode": "text", "text": "" if value is None else str(value),
                "raw": data, "audit": audit, "usage": _usage(data, response),
                "protocol": proto}
    if response["mode"] == "sync":
        urls = _urls(data, response.get("urls") or "")
        if not urls:
            raise ProtocolError(
                f"响应里没找到产物地址（按 {response.get('urls')} 解析）。"
                "带上「本地预览」里看到的响应结构核对一下字段路径")
        return {"mode": "sync", "urls": urls, "raw": data, "audit": audit,
                "usage": _usage(data, response), "protocol": proto}
    task_id = http_guard._walk(data, response.get("taskId") or "")
    if task_id in (None, ""):
        raise ProtocolError(
            f"响应里没找到任务号（按 {response.get('taskId')} 解析）。"
            "如果对方是同步返回的，把 response.mode 改成 sync")
    return {"mode": "async", "task_id": str(task_id), "raw": data, "audit": audit,
            "usage": _usage(data, response), "protocol": proto}


def _urls(data: Any, path: str) -> list[str]:
    value = http_guard._walk(data, path) if path else None
    out: list[str] = []

    def eat(item: Any) -> None:
        if isinstance(item, str):
            if item.startswith(("http://", "https://")):
                out.append(item)
        elif isinstance(item, list):
            for child in item:
                eat(child)
        elif isinstance(item, dict):
            for child in item.values():
                eat(child)

    eat(value)
    return out


def _usage(data: Any, response: dict[str, Any]) -> dict[str, Any]:
    """本次消耗：金额**和币种一起带回**。

    只抽 amount 不抽 currency 的后果是界面写「本次消耗 1.208706」——用户得自己
    猜这是元、积分还是美元。上游两种形态都有：`usage.amount`（币种在兄弟节点
    `usage.currency`）与整个 `usage` 对象，两种都要认。
    """
    path = str(response.get("usage") or "")
    if not path:
        return {}
    value = http_guard._walk(data, path)
    if value is None:
        return {}
    if isinstance(value, dict):
        amount = value.get("amount")
        if amount is None:
            amount = value.get("credits")
        out: dict[str, Any] = {}
        if amount is not None:
            out["credits"] = amount
        code = http_guard.currency_code(value.get("currency") or value.get("currency_code") or "")
        if code:
            out["currency"] = code
        return out or {"credits": value}
    out = {"credits": value}
    # 路径只到金额（`data.usage.amount`）时，币种在父节点的兄弟字段上
    parent = path.rsplit(".", 1)[0] if "." in path else ""
    if parent:
        code = http_guard.currency_code(http_guard._walk(data, parent + ".currency"))
        if code:
            out["currency"] = code
    return out


# 问价缓存：键 = (连接, 型号, 报价地址, 方法, 渲染后的请求体)，值 = (时间, 结果)。
# 只活在本进程内、20 秒过期：上游给的额度是 120 次/分钟，拖一次时长滑轨就能
# 打出几十条请求，不缓存会在拖拽途中被限流。
_PRICE_CACHE: dict[tuple[str, ...], tuple[float, dict[str, Any]]] = {}


def price(provider: dict[str, Any], model: dict[str, Any], ctx: dict[str, Any],
          key: str = "") -> dict[str, Any]:
    """向上游报价端点问一次价：**不建任务、不预扣**。

    请求体复用 `build()` 渲染出的那一份，**问价与真发同源**——各写一套的话，
    「估的是 720p、发的是 1080p」这种错位会让预估彻底失去意义。
    没声明 `price` 的型号直接抛错，调用方据此退回离线规则或「完成后结算」。
    """
    request = build(provider, model, ctx, key)
    proto = request.pop("protocol")
    block = proto.get("price") or {}
    if not block:
        raise ProtocolError("这个型号没有声明报价接口")
    base = str((provider or {}).get("base") or "")
    url = _join(base, block["path"], block["pathMode"])
    # 报价体：声明了就按声明渲染（成交与报价字段形状不同的厂商），没声明就复用提交体。
    # form 提交（data）不能塞进 json 字段，两者要分开传。
    send_json, send_data = request.get("json"), request.get("data")
    if block.get("body"):
        native = _normalized_ctx(model, ctx)
        send_json, send_data = render(block["body"], native), None
        if send_json is OMIT:
            send_json = {}
    body = send_json if send_json is not None else send_data
    cache_key = (str((provider or {}).get("id") or base),
                 str((model or {}).get("id") or (model or {}).get("name") or ""),
                 url, block["method"],
                 json.dumps(body or {}, sort_keys=True, ensure_ascii=False))
    hit = _PRICE_CACHE.get(cache_key)
    if hit and time.time() - hit[0] < PRICE_TTL:
        return dict(hit[1])
    send = {"url": url, "method": block["method"],
            "headers": {**block["headers"], **request["headers"]},
            "params": request.get("params") or {},
            "json": send_json, "data": send_data}
    try:
        status, text, ctype = _send(send, PRICE_TIMEOUT, key)
    except httpx.TimeoutException:
        raise ProtocolError(
            "问价超时：厂商报价接口没在 20s 内响应（不影响生成，稍后再看即可）") from None
    except httpx.ConnectError as exc:
        raise ProtocolError(http_guard.scrub(f"问价连不上 {url}：{exc}", key)) from None
    except httpx.HTTPError as exc:
        raise ProtocolError(http_guard.scrub(_transport_reason(exc), key)) from None
    reason = http_guard.check_response(status, text, ctype, key)
    if reason:
        raise ProtocolError(reason)
    data = _parse(text, key)
    mapping = block["response"]
    raw_amount = http_guard._walk(data, mapping["amount"])
    amount = http_guard._cost_amount(raw_amount)
    out: dict[str, Any] = {
        # 金额拿得到就算可预估：`estimate_available` 有的厂商根本不返
        "available": amount is not None,
        "amount": round(amount, 6) if amount is not None else None,
        "currency": http_guard.currency_code(http_guard._walk(data, mapping["currency"])),
        "low": None, "high": None, "confidence": "", "basis": "",
    }
    for side in ("low", "high"):
        value = http_guard._cost_amount(http_guard._walk(data, mapping[side]))
        if value is not None:
            out[side] = round(value, 6)
    for field in ("confidence", "basis"):
        value = http_guard._walk(data, mapping[field])
        if isinstance(value, str) and value.strip():
            out[field] = value.strip()[:24]
    if len(_PRICE_CACHE) >= PRICE_CACHE_MAX:
        _PRICE_CACHE.clear()
    _PRICE_CACHE[cache_key] = (time.time(), dict(out))
    return out


def poll(provider: dict[str, Any], model: dict[str, Any], task_id: str,
         proto: Optional[dict[str, Any]] = None, key: str = "") -> dict[str, Any]:
    """查一次状态。**一次**网络请求；重试与退避在 `run()` 里做，方便单测分开钉。"""
    base = str((provider or {}).get("base") or "")
    proto = proto or validate((model or {}).get("protocol") or {}, base)
    rule = proto.get("poll") or {}
    path = str(rule.get("path") or "").replace("{{task_id}}", str(task_id))
    url = _join(base, path, str(rule.get("pathMode") or "append"))
    headers = dict(rule.get("headers") or {})
    headers.update(_auth_headers(provider, key))
    request = {"url": url, "method": str(rule.get("method") or "GET"), "headers": headers,
               "params": _auth_query(provider, key), "json": None, "data": None}
    status, text, ctype = _send(request, POLL_TIMEOUT, key)
    response = proto["response"]
    retry = [int(x) for x in (rule.get("retryStatuses") or [])]
    if status in retry:
        return {"state": "retry", "status": status, "urls": [], "raw": None,
                "reason": http_guard.scrub(f"{status} 上游暂不可用", key)}
    reason = http_guard.check_response(status, text, ctype, key)
    if reason:
        return {"state": "failed", "status": status, "urls": [], "raw": None, "reason": reason}
    data = _parse(text, key)
    status_rule = response.get("status") or {}
    state = str(http_guard._walk(data, status_rule.get("path") or "data.status") or "").lower()
    success = [s.lower() for s in (status_rule.get("success") or [])]
    failed = [s.lower() for s in (status_rule.get("failed") or [])]
    urls = _urls(data, response.get("urls") or "")
    if state in failed:
        detail = http_guard.scrub(
            str(http_guard._walk(data, response.get("error") or "") or ""), key)
        return {"state": "failed", "status": status, "urls": [], "raw": data,
                "reason": detail[:200] or f"任务失败（状态 {state or '?'}）"}
    pending = [s.lower() for s in (status_rule.get("pending") or [])]
    # 产物地址已出现且状态不在 pending 里 = 完成。fal 这类「查结果端点」
    # 完成时回产物本体、没有 status 字段，只认 success 清单会永远 running。
    if state in success or (urls and state not in pending):
        if not urls and not (proto.get("download") or {}):
            # 没有 download 段的协议，成功却拿不到地址就是配置错——当场报，
            # 不要交给 run 再猜。声明了 download 的（成片另开端点取）走另一条。
            return {"state": "failed", "status": status, "raw": data,
                    "reason": "任务显示成功，但产物地址为空（检查 response.urls 路径）"}
        file_id = http_guard._walk(data, response.get("fileId") or "") \
            if response.get("fileId") else ""
        return {"state": "finished", "status": status, "urls": urls, "raw": data,
                "file_id": str(file_id or ""),
                "usage": _usage(data, response)}
    return {"state": "running", "status": status, "urls": [], "raw": data,
            "message": state or "等待中"}


def run(provider: dict[str, Any], model: dict[str, Any], ctx: dict[str, Any], *,
        key: str = "", on_progress: Optional[Callable[[dict[str, Any]], None]] = None,
        should_stop: Optional[Callable[[], bool]] = None,
        sleep: Callable[[float], None] = time.sleep) -> dict[str, Any]:
    """提交 + 轮询到完成。`should_stop` 命中时**只停止轮询，不重新提交**。

    取消语义（踩过的坑）：取消后如果图省事重新提交一次，用户会看到同一个任务
    生成两遍、扣两次费。取消只代表「不再等」，任务身份始终保留，用户可以随时
    再用原 task_id 续查。
    """
    started = time.time()
    peek = validate((model or {}).get("protocol") or {},
                    str((provider or {}).get("base") or ""))
    # 参考图必须先换成上游能取到的链接，再渲染提交体——否则 body 里的
    # `{{refs.images}}` 还是本机的 `/assets/...`，上游拿到是一串没用的路径
    _upload_refs(provider, peek, ctx, key)
    handle = submit(provider, model, ctx, key)
    if handle["mode"] == "sync":
        return handle
    if handle["mode"] == "text" and str((model or {}).get("capability") or "") \
            in ("image", "video", "audio"):
        # 对话契约被拿来生成图片/视频：以前这里直接 KeyError('task_id')，
        # 任务 error 只有一个英文词。说清是协议套错、该去哪改。
        # 文本型号合法走 text 模式，不拦。
        return {"mode": "text", "state": "failed", "urls": [],
                "audit": handle.get("audit") or {},
                "message": "这个型号套的是对话契约（/chat/completions），"
                           "上游回的是文本、不是图片/视频产物。多半是添加型号时"
                           "能力选错或厂商没声明媒体端点：到「模型接入」把该型号"
                           "能力改对后重新采纳，或手写媒体协议"}
    if handle["mode"] == "text":
        return handle
    proto = handle["protocol"]
    # 预览留痕跟着每种收尾走：任务记录要能回答「我们到底发了什么」。
    # 异步分支以前只带 task_id 回来，`request` 永远是 {}，上游说参数不对时无从对证。
    audit = handle.get("audit") or {}
    rule = proto.get("poll") or {}
    interval = float(rule.get("interval") or 3.0)
    backoff = float(rule.get("backoff") or 1.5)
    max_interval = float(rule.get("maxInterval") or 15.0)
    max_wait = float(rule.get("maxWait") or 600.0)
    max_retry = int(rule.get("maxRetries") or 0)
    retries = 0
    last = "已提交，等待对方受理"
    while True:
        if should_stop and should_stop():
            return {"mode": "async", "task_id": handle["task_id"], "audit": audit, "state": "canceled",
                    "urls": [], "elapsed": int(time.time() - started),
                    "message": "已取消等待（任务没有重新提交，可凭 task_id 续查）"}
        elapsed = time.time() - started
        if elapsed > max_wait:
            return {"mode": "async", "task_id": handle["task_id"], "audit": audit, "state": "timeout",
                    "urls": [], "elapsed": int(elapsed),
                    "message": f"等待超过 {int(max_wait)}s，任务可能还在对方队列里，"
                               "可凭 task_id 续查"}
        sleep(interval)
        try:
            result = poll(provider, model, handle["task_id"], proto, key)
        except ProtocolError as exc:
            result = {"state": "retry", "reason": str(exc)}
        except httpx.HTTPError as exc:
            result = {"state": "retry", "reason": http_guard.scrub(f"查询失败：{exc}", key)}
        if result["state"] == "retry":
            retries += 1
            if retries > max_retry:
                return {"mode": "async", "task_id": handle["task_id"], "audit": audit, "state": "failed",
                        "urls": [], "elapsed": int(time.time() - started),
                        "message": f"连续 {retries} 次查询失败：{result.get('reason') or '上游不可用'}"}
            interval = min(max_interval, interval * backoff)
            last = f"{result.get('reason') or '上游暂不可用'}，{int(interval)}s 后重试"
            if on_progress:
                on_progress({"state": "running", "text": last,
                             "elapsed": int(time.time() - started)})
            continue
        if result["state"] == "finished":
            urls = result["urls"]
            if not urls and (proto.get("download") or {}).get("mode") == "json-url":
                # 海螺 v1 形态：轮询成功只给 file_id，下载链接要二次 retrieve
                file_id = str(result.get("file_id") or "")
                if not file_id:
                    return {"mode": "async", "task_id": handle["task_id"], "audit": audit,
                            "state": "failed", "urls": [],
                            "elapsed": int(time.time() - started),
                            "message": "任务显示成功，但响应里没有 file_id（检查 response.fileId 路径）"}
                try:
                    urls = _retrieve_urls(provider, proto, file_id, key)
                except ProtocolError as exc:
                    return {"mode": "async", "task_id": handle["task_id"], "audit": audit,
                            "state": "failed", "urls": [],
                            "elapsed": int(time.time() - started),
                            "message": f"取下载链接失败：{exc}"}
            if not urls:
                # 响应里没有地址：这类厂商的成片只能从 `download` 端点取，JSON 里
                # 只有状态。取不到才是真失败，不能报「成功但没有产物」交给前端
                saved = _download_content(provider, proto, handle["task_id"], key)
                if not saved:
                    return {"mode": "async", "task_id": handle["task_id"], "audit": audit,
                            "state": "failed", "urls": [],
                            "elapsed": int(time.time() - started),
                            "message": "任务显示成功，但响应里没有产物地址。给这类厂商"
                                       "声明 download 段（成片从哪个端点取），或检查 "
                                       "response.urls 的字段路径"}
                return {"mode": "async", "task_id": handle["task_id"], "audit": audit, "state": "finished",
                        "urls": [], "files": [saved], "raw": result.get("raw"),
                        "usage": result.get("usage") or {},
                        "elapsed": int(time.time() - started), "protocol": proto}
            return {"mode": "async", "task_id": handle["task_id"], "audit": audit, "state": "finished",
                    "urls": urls, "raw": result.get("raw"),
                    "usage": result.get("usage") or {},
                    "elapsed": int(time.time() - started), "protocol": proto}
        if result["state"] == "failed":
            return {"mode": "async", "task_id": handle["task_id"], "audit": audit, "state": "failed",
                    "urls": [], "elapsed": int(time.time() - started),
                    "message": result.get("reason") or "任务失败"}
        last = result.get("message") or last
        if on_progress:
            on_progress({"state": "running", "text": f"第三方生成中 · {last}",
                         "elapsed": int(time.time() - started)})


def _catalog_rows(data: Any) -> Optional[list]:
    """目录响应的行列表：顶层 list，或 `data` / `models` / `items` / `results`。

    找不到就回 None——「结构像不像模型目录」与「抽不抽得出型号」共用这一份
    判定，两处口径分叉就会出现「判连通但型号为空」或反过来的假绿。
    """
    if isinstance(data, list):
        return data
    if isinstance(data, dict):
        for key in ("data", "models", "items", "results"):
            if isinstance(data.get(key), list):
                return data[key]
    return None


def _is_catalog_path(path: str) -> bool:
    """这个探测路径是不是在问「模型目录」（`/models`、`/v1/models`、`/api/tags`…）。

    策略表里媒体类连接的探测路径是 `/`（只验地址活着、回的是不是 API），
    那种不该按目录结构判；但只要路径指向目录，响应就必须是目录的形状。
    """
    segments = [seg for seg in str(path or "").split("?")[0].split("/") if seg]
    return bool(segments) and segments[-1].lower() in {"models", "model", "tags"}


def probe(provider: dict[str, Any], path: str = "/models", method: str = "GET",
          key: str = "") -> dict[str, Any]:
    """连通性自检 / 拉目录：打一次只读端点，把结论翻成人话。

    刻意只做 GET：`/models` 这类端点不会扣费，也不会生成东西。要「测试对话」
    就传 path=/chat/completions 并自己给 body——那是另一件事，不在通用探测里做，
    免得有人在设置页点一下「测试」就被扣了钱。

    **200 不等于连通**（P0-4.5）：base_url 少了 `/v1` 时，`GET /models`
    经常打到官网首页 / SPA 兜底页，200 + 一整页 HTML，以前照样判 ok，
    用户看到「测试通过」却一个型号都拉不到。现在判据是：响应必须是可解析
    JSON；路径指向目录时结构还得像模型列表（`_catalog_rows`）；明确的
    JSON 错误体由 `http_guard.check_response` 先行判失败。HTML / 非 JSON /
    空响应一律判失败并给人话原因。
    """
    base = str((provider or {}).get("base") or "").rstrip("/")
    if not base:
        return {"ok": False, "reason": "还没填 API 地址"}
    probe_path = "/" + str(path or "/models").lstrip("/")
    url = base + probe_path
    headers = dict((_provider_static_headers(provider)))
    try:
        headers.update(_auth_headers(provider, key))
    except ProtocolError as exc:
        # AK:SK 格式错这类凭据形状问题是用户可修的，连接测试要回人话而不是 500
        return {"ok": False, "reason": str(exc)}
    request = {"url": url, "method": str(method or "GET").upper(), "headers": headers,
               "params": _auth_query(provider, key), "json": None, "data": None}
    started = time.time()
    try:
        status, text, ctype = _send(request, POLL_TIMEOUT, key)
    except ProtocolError as exc:
        return {"ok": False, "reason": str(exc)}
    except httpx.TimeoutException:
        return {"ok": False, "reason": "连接超时（30s）"}
    except httpx.ConnectError as exc:
        return {"ok": False, "reason": http_guard.scrub(f"连不上地址：{exc}", key)}
    except httpx.HTTPError as exc:
        return {"ok": False, "reason": http_guard.scrub(_transport_reason(exc), key)}
    latency = int((time.time() - started) * 1000)
    reason = http_guard.check_response(status, text, ctype, key)
    if reason:
        return {"ok": False, "status": status, "latency_ms": latency, "reason": reason}
    try:
        data = json.loads(text) if text.strip() else None
    except ValueError:
        data = None
    if not isinstance(data, (dict, list)):
        # HTML 首页 / SPA 兜底 / 纯文本 / 空响应：地址活着，但回的不是 API。
        # 这是最常见的「测试假绿」——base_url 少了 /v1，或填的是官网地址。
        return {"ok": False, "status": status, "latency_ms": latency,
                "content_type": ctype,
                "reason": "地址返回的是网页不是 API，请检查 base_url 是否少了 /v1"
                          "（或填的是官网 / 控制台地址，不是接口地址）"}
    if _is_catalog_path(probe_path) and _catalog_rows(data) is None:
        return {"ok": False, "status": status, "latency_ms": latency,
                "content_type": ctype,
                "reason": "地址返回了 JSON，但不是模型目录（没有 data / models 列表），"
                          "请检查 base_url 是否少了 /v1，或目录路径填得不对"}
    return {"ok": True, "status": status, "latency_ms": latency, "raw": data,
            "models": _model_ids(data), "meta": model_meta(data)}


def _provider_static_headers(provider: dict[str, Any]) -> dict[str, str]:
    out: dict[str, str] = {}
    for name, value in ((provider or {}).get("headers") or {}).items():
        if str(name or "").strip().lower() in http_guard.FORBIDDEN_HEADERS:
            continue
        out[str(name)] = str(value)
    return out


def _model_ids(data: Any) -> list[str]:
    """从常见的目录响应里抽模型名（OpenAI 的 data[].id，或 results/items 同形）。"""
    rows = _catalog_rows(data)
    out: list[str] = []
    for row in rows or []:
        if isinstance(row, str):
            name = row
        elif isinstance(row, dict):
            name = str(row.get("id") or row.get("name") or row.get("model") or "")
        else:
            continue
        name = name.strip()
        if name and name not in out:
            out.append(name)
    return out


# 各家目录响应里「窗口 / 输出上限」的字段名。OpenRouter 放在 top_provider 里，
# vLLM 叫 max_model_len，Mistral 叫 max_context_length —— 各家都不统一，
# 所以按名字逐个试，而不是只认 context_length 一个。
_CONTEXT_KEYS = ("context_length", "context_window", "max_context_length",
                 "max_model_len", "max_input_tokens", "input_token_limit",
                 "context_size", "n_ctx")
_OUTPUT_KEYS = ("max_output_tokens", "max_completion_tokens", "max_output")


def _extract_modalities(row: dict[str, Any]) -> list[str]:
    """从上游目录记录里抽输入模态（如 `["text", "image"]`）。"""
    arch = row.get("architecture") if isinstance(row.get("architecture"), dict) else {}
    caps = row.get("capabilities") if isinstance(row.get("capabilities"), dict) else {}
    raw = (row.get("input_modalities") or arch.get("input_modalities")
           or caps.get("input_modalities") or row.get("modalities"))
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    for item in raw:
        val = str(item or "").strip().lower()[:20]
        if val and val not in out:
            out.append(val)
        if len(out) >= 8:
            break
    return out


def _extract_created(row: dict[str, Any]) -> int:
    """从上游目录记录里抽发布时间戳（Unix 秒，无则返回 0）。"""
    for key in ("created", "created_at"):
        raw = row.get(key)
        if isinstance(raw, bool) or raw is None:
            continue
        try:
            val = int(float(raw))
        except (TypeError, ValueError):
            continue
        if val > 0:
            return val
    return 0


def _meta_of_row(row: dict[str, Any]) -> dict[str, Any]:
    """从一条目录记录里抽元数据：窗口 / 输出上限 / 端点类型 / 模态 / 发布时间 / 归属。

    `endpoints` 与 `owner` 是**上游自己说的**产物类型（`image-generation`、
    `openai-video`、`doubao`…）。导入面板靠它分图片组与视频组——按型号名猜，
    `deepseek-v4-pro` 这种会被当成图片模型挤进推荐位（2026-12-11 实测）。
    `input_modalities` 与 `created` 供 AI 助手识别看图能力并自动挑最新多模态型号。
    """
    out: dict[str, Any] = {}

    def _pick(bag: dict[str, Any], keys: tuple[str, ...]) -> int:
        for key in keys:
            try:
                value = int(float(bag.get(key) or 0))
            except (TypeError, ValueError):
                continue
            if value > 0:
                return value
        return 0

    nested = [row]
    for key in ("top_provider", "limits", "capabilities"):
        if isinstance(row.get(key), dict):
            nested.append(row[key])
    for bag in nested:
        if "context_window" not in out:
            value = _pick(bag, _CONTEXT_KEYS)
            if value:
                out["context_window"] = value
        if "max_output" not in out:
            value = _pick(bag, _OUTPUT_KEYS)
            if value:
                out["max_output"] = value
    ends = row.get("supported_endpoint_types") or row.get("endpoint_types")
    if isinstance(ends, list):
        clean = [str(x).strip()[:40] for x in ends if str(x).strip()][:8]
        if clean:
            out["endpoints"] = clean
    mods = _extract_modalities(row)
    if mods:
        out["input_modalities"] = mods
    # 输出模态：OpenRouter 式 `architecture.modality: "text->image"` 与
    # `output_modalities: ["video"]`。以前只抽输入模态，拉目录分类拿不到
    # 产物信息，只能整表一个标签（2026-12-23 任务E P1-1）。
    arch = row.get("architecture") if isinstance(row.get("architecture"), dict) else {}
    caps = row.get("capabilities") if isinstance(row.get("capabilities"), dict) else {}
    modality = str(arch.get("modality") or row.get("modality") or "").strip()[:60]
    if modality:
        out["modality"] = modality
        if "->" in modality and not mods:
            left = [p.strip() for p in modality.rsplit("->", 1)[0].split("+")
                    if p.strip() in ("text", "image", "video", "audio")]
            if left:
                out["input_modalities"] = left
    raw_out = (row.get("output_modalities") or arch.get("output_modalities")
               or caps.get("output_modalities"))
    if isinstance(raw_out, list):
        clean_out = [str(x).strip().lower()[:20] for x in raw_out
                     if str(x).strip().lower() in ("text", "image", "video", "audio")][:4]
        if clean_out:
            out["output_modalities"] = clean_out
    created = _extract_created(row)
    if created:
        out["created"] = created
    owner = str(row.get("owned_by") or "").strip()
    if owner:
        out["owner"] = owner[:40]
    return out


def model_meta(data: Any) -> dict[str, dict[str, Any]]:
    """目录响应 → ``{型号名: {context_window, max_output}}``。

    为什么要抽：助手预算是按窗口算的（`agent_context`）。上游肯给窗口就别再按
    模型名猜——改名发布、自建网关的模型名猜不出来，只能保守按 32K 估，等于把
    一个 128K 的模型当 32K 用。抽到的值随目录一起落盘，采纳型号时写进模型行。
    """
    if not isinstance(data, (dict, list)):
        return {}
    rows = data if isinstance(data, list) else None
    if rows is None:
        for key in ("data", "models", "items", "results"):
            if isinstance(data.get(key), list):
                rows = data[key]
                break
    out: dict[str, dict[str, Any]] = {}
    for row in rows or []:
        if not isinstance(row, dict):
            continue
        name = str(row.get("id") or row.get("name") or row.get("model") or "").strip()
        if not name:
            continue
        info = _meta_of_row(row)
        if info:
            out.setdefault(name, {}).update(info)
    return out


def _standard_options(fid: str, kind: str = "video") -> list[dict[str, Any]]:
    """标准面里这一项的档位：草稿也要能直接渲染出下拉，不能是空表。"""
    from . import gen_standard

    try:
        facets = gen_standard.facets(kind)
    except Exception:  # noqa: BLE001 - 标准面读不出来时退化成空档，别的草稿照用
        return []
    for facet in facets:
        if str(facet.get("id")) == fid:
            return [{"value": str(item.get("value")), "label": str(item.get("label"))}
                    for item in facet.get("options") or [] if isinstance(item, dict)]
    return []


# 预设自带的参数声明：只声明「这一协议会用到的那几个通用字段」，**不写死可选值**
# ——同一家中转站的型号之间，支持的清晰度与时长并不一样（H3 有 480p/768p/1440p，
# 有的型号固定 15 秒），列一套档位等于替厂商撒谎。默认值留空时 `render()` 会把
# 整个字段省略，上游就用型号自己的默认。
#
# 名字必须是标准名（`aspect_ratio` / `duration`）：这里是「新建连接」的起点，
# 写 `ratio` / `seconds` 的话，从这里长出来的每一条连接都带着上游字段名，后面
# 每一层（应用页、画布胶囊、导出插件包）都要再翻译一次——「每个界面不一样」的源头。
# 请求体里的键仍可以是上游字段（`"seconds": "{{params.duration}}"`），参数名不行。
# hardcode-ok: 与 presets() 同源——参数声明跟着协议走，迁到 _spec 会分成两处。
PRESET_PARAMS: dict[str, dict[str, Any]] = {
    "openai-videos": {
        "resolution": {"label": "清晰度", "type": "text", "default": "",
                       "hint": "按型号填，如 768p / 720p；留空用型号默认"},
        "aspect_ratio": {"type": "select", "default": "",
                         "options": _standard_options("ratio"),
                         "hint": "留空用型号默认；只认一种画幅的型号删掉不适用的档"},
        "duration": {"type": "number", "default": "",
                     "min": 1, "max": 60,
                     "hint": "留空用型号默认；固定 15 秒的型号不要填"},
    },
    # 下面三种是「时长必须是字符串」的接口（`"seconds": "5"`）。用 number 类型会发出
    # 数字 5，严格校验的上游直接 400，所以声明成 text，让用户自己写 "5" / "-1"。
    "videos-metadata": {
        "resolution": {"label": "清晰度", "type": "text", "default": "",
                       "hint": "如 480p / 1080p；留空用型号默认"},
        "aspect_ratio": {"type": "select", "default": "",
                         "options": _standard_options("ratio"),
                         "hint": "留空用型号默认；只认一种画幅的型号删掉不适用的档"},
        "duration": {"type": "text", "default": "",
                     "hint": "字符串，如 5；-1 让模型自己选；留空用默认"},
    },
    "task-video": {
        "resolution": {"label": "清晰度", "type": "text", "default": "",
                       "hint": "如 480p / 768p / 1440p；留空用型号默认"},
        "aspect_ratio": {"type": "select", "default": "",
                         "options": _standard_options("ratio"),
                         "hint": "留空用型号默认；只认一种画幅的型号删掉不适用的档"},
        "duration": {"type": "text", "default": "",
                     "hint": "字符串，如 3 / 5；留空用默认"},
    },
    "task-image": {
        "resolution": {"label": "清晰度", "type": "text", "default": "",
                       "hint": "如 1k / 2k；留空用型号默认"},
        "output_format": {"label": "输出格式", "type": "text", "default": "",
                          "hint": "jpeg / png；留空用型号默认"},
    },
    "openai-image": {
        "resolution": {"label": "画面尺寸", "type": "text", "default": "",
                       "hint": "如 1024x1024；留空用型号默认"},
        "count": {"label": "出图张数", "type": "int", "default": 1,
                  "min": 1, "max": 10},
    },
    "videos-task": {
        "aspect_ratio": {"type": "select", "default": "",
                         "options": _standard_options("ratio"),
                         "hint": "留空用型号默认"},
        "duration": {"type": "number", "default": "", "min": 1, "max": 60,
                     "hint": "秒；留空用型号默认"},
    },
}


PARAM_TYPES = ("text", "textarea", "number", "int", "bool", "switch", "select", "media")
# 参数声明里的 `send`。**两种都是实测形态**，拼错就在这里红，别让它静默通过
# （拼错等于没声明，400 会在线上才暴露）：
#   tier   上游只认计费档词（1k/2k/4k），提交前把像素换回档位（zzai / seedream 系）；
#   pixels 上游只收 WIDTHxHEIGHT，档位只是计价口径（A2A Fans 的 size）——原样发，
#          显式写出来是为了和「忘了声明」区分开，门禁也据此判断这条契约是自洽的。
SEND_MODES = ("tier", "pixels")
PARAM_KEY_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")


def clean_params(raw: Any, where: str = "params") -> dict[str, dict[str, Any]]:
    """参数声明归一：内置草稿与插件自带的参数共用这一套口径。

    类型白名单与 AI 应用参数（`app_schema.PARAM_TYPES`）的区别只有 `int` /
    `textarea`——模型参数要能说清「时长必须是整数」「提示词是长文本」，应用表单
    不需要。这不是两份清单：一个是协议参数的合法集合，一个是应用参数的合法集合。
    """
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ProtocolError(f"{where} 必须是对象（参数名 → 声明）")
    if len(raw) > 24:
        raise ProtocolError(f"{where} 最多 24 项")
    out: dict[str, dict[str, Any]] = {}
    for key, decl in raw.items():
        name = str(key or "")
        if not PARAM_KEY_RE.match(name):
            raise ProtocolError(f"{where} 的键只能小写字母开头、只含字母/数字/下划线：{name[:32]}")
        if not isinstance(decl, dict):
            raise ProtocolError(f"{where}.{name} 必须是对象")
        kind = str(decl.get("type") or "text").lower()
        if kind not in PARAM_TYPES:
            raise ProtocolError(f"{where}.{name}.type 只能是 {'/'.join(PARAM_TYPES)}")
        row: dict[str, Any] = {
            "label": str(decl.get("label") or name)[:60],
            "type": kind,
            "default": decl.get("default") if decl.get("default") is not None else "",
            "hint": str(decl.get("hint") or "")[:200],
        }
        if kind in ("number", "int"):
            for bound in ("min", "max"):
                if decl.get(bound) is not None:
                    row[bound] = float(decl[bound])
        if kind == "select":
            options = decl.get("options")
            if not isinstance(options, list) or not options or len(options) > 32:
                raise ProtocolError(f"{where}.{name}.options 必须是非空数组，最多 32 项")
            row["options"] = options[:32]
        # `send` 声明「这个参数发给上游前要换成什么写法」，是 `native_values()`
        # 的唯一依据。这里是白名单重建，漏掉它，插件安装 / 连接导出再导入之后
        # 型号就悄悄退回像素值，400 重新出现。
        send = str(decl.get("send") or "").strip().lower()
        if send:
            if send not in SEND_MODES:
                raise ProtocolError(f"{where}.{name}.send 只能是 {'/'.join(SEND_MODES)}")
            row["send"] = send
        out[name] = row
    return out


def presets() -> dict[str, dict[str, Any]]:
    """协议草稿：只放真跑通过的几种，别塞一堆没验证的模板。"""
    return {
        "openai-chat": validate({
            "version": VERSION,
            "submit": {"method": "POST", "path": "/chat/completions", "pathMode": "append",
                       "headers": {}, "bodyMode": "json",
                       "body": {"model": "{{params.model}}",
                                "messages": "{{params.messages}}",
                                "stream": False}},
            "response": {"mode": "text", "text": "data.choices[0].message.content"},
        }),
        # OpenAI 风格同步生图（/images/generations，路径相对 base——base 已含
        # /v1 或 /api/v1 时正好拼对）。openai-compatible 连接下的图片型号套
        # 这份，不再套对话契约（2026-12-23：套错后生成 error 只有 'task_id'）。
        "openai-image": validate({
            "version": VERSION,
            "submit": {"method": "POST", "path": "/images/generations",
                       "pathMode": "append", "headers": {}, "bodyMode": "json",
                       "body": {"model": "{{params.model}}",
                                "prompt": "{{prompt}}",
                                "size": "{{params.resolution}}",
                                "n": "{{params.count}}",
                                "response_format": "url"}},
            "response": {"mode": "sync", "urls": "data[].url",
                         "error": "error.message"},
        }),
        # OpenAI 风格视频任务的相对路径版（/videos，base 已含版本段时用）：
        # 提交回 id、轮询状态、成片或在 unsigned_urls 或走 content 下载。
        "videos-task": validate({
            "version": VERSION,
            "submit": {"method": "POST", "path": "/videos", "pathMode": "append",
                       "headers": {}, "bodyMode": "json",
                       "body": {"model": "{{params.model}}",
                                "prompt": "{{prompt}}",
                                "aspect_ratio": "{{params.aspect_ratio}}",
                                "duration": "{{params.duration}}",
                                "image_urls": "{{refs.images}}"}},
            "response": {"mode": "async", "taskId": "id", "urls": "unsigned_urls",
                         "status": {"path": "status",
                                    "success": ["completed", "succeeded"],
                                    "pending": ["queued", "pending", "in_progress",
                                                "processing", "running"],
                                    "failed": ["failed", "error", "canceled"]},
                         "error": "error.message"},
            "download": {"method": "GET", "path": "/videos/{{task_id}}/content",
                         "pathMode": "append", "headers": {}},
            "poll": {"method": "GET", "path": "/videos/{{task_id}}",
                     "pathMode": "append", "interval": 5, "backoff": 1.2,
                     "maxInterval": 20, "maxWait": 1800, "maxRetries": 6},
        }),
        "rest-async": validate({
            "version": VERSION,
            "submit": {"method": "POST", "path": "/v1/generate", "pathMode": "append",
                       "headers": {}, "bodyMode": "json",
                       "body": {"prompt": "{{prompt}}",
                                "size": "{{params.width}}x{{params.height}}"}},
            "response": {"mode": "async", "taskId": "data.task_id",
                         "urls": "data.results[].url",
                         "status": {"path": "data.status",
                                    "success": ["succeeded"], "failed": ["failed"]},
                         "usage": "data.usage.credits"},
            "poll": {"method": "GET", "path": "/v1/tasks/{{task_id}}", "pathMode": "append"},
        }),
        "rest-sync": validate({
            "version": VERSION,
            "submit": {"method": "POST", "path": "/v1/images", "pathMode": "append",
                       "headers": {}, "bodyMode": "json",
                       "body": {"prompt": "{{prompt}}", "n": 1}},
            "response": {"mode": "sync", "urls": "data[].url"},
        }),
        # OpenAI 风格视频任务（/v1/videos）：提交回任务号 → 轮询 → 内容从独立端点
        # 下二进制。MiniMax / Seedance / Wan 系的中转站基本都是这个形状，所以做成
        # 预设而不是给某一家写分支：换厂商只改 base 与型号名。
        #
        # 三个字段是这类接口的通用约定，不是某家私有：`image_urls` 收公网链接
        # （本地图先过 upload 段换链接）、`seconds`/`resolution`/`ratio` 描述成片，
        # 取不到值的字段会被 render 整段省略（固定 15 秒的型号不传 seconds 也合法）。
        "openai-videos": validate({
            "version": VERSION,
            "submit": {"method": "POST", "path": "/v1/videos", "pathMode": "append",
                       "headers": {}, "bodyMode": "json",
                       "body": {"model": "{{params.model}}",
                                "prompt": "{{prompt}}",
                                "resolution": "{{params.resolution}}",
                                "ratio": "{{params.aspect_ratio}}",
                                "seconds": "{{params.duration}}",
                                "image_urls": "{{refs.images}}",
                                "audio_urls": "{{refs.audios}}"}},
            "upload": {"method": "POST", "path": "/v1/uploads", "pathMode": "append",
                       "headers": {}, "field": "file", "url": "data.url"},
            "response": {"mode": "async", "taskId": "id",
                         "status": {"path": "status",
                                    "success": ["completed", "succeeded"],
                                    "pending": ["queued", "in_progress", "processing"],
                                    "failed": ["failed", "error", "canceled"]},
                         "error": "error.message"},
            "download": {"method": "GET", "path": "/v1/videos/{{task_id}}/content",
                         "pathMode": "append", "headers": {}},
            "poll": {"method": "GET", "path": "/v1/videos/{{task_id}}", "pathMode": "append",
                     "interval": 10, "backoff": 1.2, "maxInterval": 20,
                     "maxWait": 1800, "maxRetries": 6},
        }),
        # 同一个 /v1/videos，但成片地址在 `metadata.url`、生成参数收在 `metadata` 里。
        # 与上一份的差别全在字段名和嵌套位置，所以各留一份草稿，不在代码里按厂商名分流。
        # 注意 `metadata.url` 在未完成时是空串：`_urls()` 只吃 http(s)，空串自然被忽略。
        "videos-metadata": validate({
            "version": VERSION,
            "submit": {"method": "POST", "path": "/v1/videos", "pathMode": "append",
                       "headers": {}, "bodyMode": "json",
                       "body": {"model": "{{params.model}}",
                                "prompt": "{{prompt}}",
                                "seconds": "{{params.duration}}",
                                "images": "{{refs.images}}",
                                "metadata": {"resolution": "{{params.resolution}}",
                                             "ratio": "{{params.aspect_ratio}}"}}},
            "upload": {"method": "POST", "path": "/v1/files/upload", "pathMode": "append",
                       "headers": {}, "field": "file", "url": "url"},
            "response": {"mode": "async", "taskId": "id", "urls": "metadata.url",
                         "status": {"path": "status",
                                    "success": ["completed"],
                                    "pending": ["queued", "in_progress"],
                                    "failed": ["failed", "canceled"]},
                         "error": "error.message", "usage": "usage.amount"},
            "download": {"method": "GET", "path": "/v1/videos/{{task_id}}/content",
                         "pathMode": "append", "headers": {}},
            "poll": {"method": "GET", "path": "/v1/videos/{{task_id}}", "pathMode": "append",
                     "interval": 5, "backoff": 1.2, "maxInterval": 20,
                     "maxWait": 3600, "maxRetries": 6},
        }),
        # 「通用任务」族：提交回任务号，查询回 `{code, data:{status, result_url}}`。
        # 状态是大写枚举（SUCCESS / FAILURE），`poll()` 两边都转小写比，所以这里写
        # 原样大小写即可。视频 / 图片 / 音频 / 3D 只有提交路径不同，响应结构一致——
        # 所以按「路径」各留一份，而不是给每家用一份。
        "task-video": validate({
            "version": VERSION,
            "submit": {"method": "POST", "path": "/v1/video/generations",
                       "pathMode": "append", "headers": {}, "bodyMode": "json",
                       "body": {"model": "{{params.model}}",
                                "prompt": "{{prompt}}",
                                "seconds": "{{params.duration}}",
                                "images": "{{refs.images}}",
                                "metadata": {"resolution": "{{params.resolution}}",
                                             "ratio": "{{params.aspect_ratio}}",
                                             "audio_urls": "{{refs.audios}}"}}},
            "upload": {"method": "POST", "path": "/v1/files/upload", "pathMode": "append",
                       "headers": {}, "field": "file", "url": "url"},
            "response": {"mode": "async", "taskId": "id", "urls": "data.result_url",
                         "status": {"path": "data.status",
                                    "success": ["SUCCESS"],
                                    "pending": ["NOT_START", "SUBMITTED", "IN_PROGRESS",
                                                "MODAL"],
                                    "failed": ["FAILURE"]},
                         "error": "data.fail_reason", "usage": "data.usage.amount"},
            "poll": {"method": "GET", "path": "/v1/video/generations/{{task_id}}",
                     "pathMode": "append", "interval": 5, "backoff": 1.2,
                     "maxInterval": 20, "maxWait": 3600, "maxRetries": 6},
        }),
        "task-image": validate({
            "version": VERSION,
            "submit": {"method": "POST", "path": "/v1/image/generations",
                       "pathMode": "append", "headers": {}, "bodyMode": "json",
                       "body": {"model": "{{params.model}}",
                                "prompt": "{{prompt}}",
                                "images": "{{refs.images}}",
                                "metadata": {"resolution": "{{params.resolution}}",
                                             "output_format": "{{params.output_format}}"}}},
            "upload": {"method": "POST", "path": "/v1/files/upload", "pathMode": "append",
                       "headers": {}, "field": "file", "url": "url"},
            "response": {"mode": "async", "taskId": "id", "urls": "data.result_url",
                         "status": {"path": "data.status",
                                    "success": ["SUCCESS"],
                                    "pending": ["NOT_START", "SUBMITTED", "IN_PROGRESS",
                                                "MODAL"],
                                    "failed": ["FAILURE"]},
                         "error": "data.fail_reason", "usage": "data.usage.amount"},
            "poll": {"method": "GET", "path": "/v1/image/generations/{{task_id}}",
                     "pathMode": "append", "interval": 4, "backoff": 1.2,
                     "maxInterval": 15, "maxWait": 900, "maxRetries": 6},
        }),
    }


# ---------------------------------------------------------------- 协议库（内置 + 插件）
#
# 草稿只有一份清单，插件是这份清单的**第二个来源**，不是第二份清单。
# 所以这里不新造一张「插件协议表」，而是让 `presets()` 的结果多一层来源：
# 取用一律走 `library()`，谁写的、哪一版，在条目里如实标出来（`source` / `updated`）。
#
# 为什么不把协议写进代码：一家厂商换一个字段（成片在 `metadata.url` 还是
# `data.result_url`），就要发一个版本。声明式协议的整份内容本来就是数据，
# 让它跟着插件包走，加一家、修一处都不用发版。
#
# 缓存的理由与 `node_spec._plugin_declarations()` 一致：读注册表 + 读 manifest 是
# 磁盘 IO，而这条路径在每次取协议时都会走。TTL 短到改完立刻生效，又不会每个请求
# 都去摸一遍文件。

PLUGIN_TTL = 3.0
_PLUGIN_CACHE: dict[str, Any] = {}
_BUILTIN_CACHE: dict[str, dict[str, Any]] = {}


def plugin_library() -> dict[str, dict[str, Any]]:
    """已启用插件声明的接口契约。停用 / 卸载即从库里消失。

    条目形状（插件包里的 `contracts.<名字>`）::

        {"label": "面向人的名字", "capability": "video", "updated": "2026-12-01",
         "protocol": {...五段...}, "params": {...参数声明...}}

    `protocol` 与 `params` 都过校验才进库；坏一条只丢这一条，其余照常可用——
    插件里写错一个字不该让整个生成链打不开。
    """
    now = time.monotonic()
    hit = _PLUGIN_CACHE.get("rows")
    if hit is not None and now - float(_PLUGIN_CACHE.get("at") or 0) < PLUGIN_TTL:
        return hit
    rows: dict[str, dict[str, Any]] = {}
    try:
        from . import channel_plugins, plugin_spec

        for rec in channel_plugins.read_registry().get("plugins") or []:
            pid = str(rec.get("id") or "")
            if not pid or rec.get("removed") or not rec.get("enabled"):
                continue
            if pid in plugin_spec.BUILTIN_IDS:
                continue
            manifest = plugin_spec.manifest_of(pid)
            for name, entry in (manifest.get("contracts") or {}).items():
                rows[str(name)] = {**entry, "source": f"plugin:{pid}",
                                   "plugin_label": str(manifest.get("name") or pid)[:60]}
    except Exception as exc:  # noqa: BLE001 - 插件层异常不该让生成链打不开
        diag.note("model_protocol.plugin_library", exc)
    _PLUGIN_CACHE.update({"at": now, "rows": rows})
    return rows


def reset_plugin_cache() -> None:
    """插件安装 / 启停 / 卸载后清缓存，让新契约立刻可用（与 node_spec 同一套口径）。"""
    _PLUGIN_CACHE.clear()


def _builtin_library() -> dict[str, dict[str, Any]]:
    """内置草稿 + 它的参数声明。代码常量，算一次就够；调用方要改请 deepcopy。"""
    if not _BUILTIN_CACHE:
        for name, proto in presets().items():
            _BUILTIN_CACHE[name] = {
                "label": name,
                "capability": "",
                "updated": "",
                "protocol": proto,
                "params": dict(PRESET_PARAMS.get(name) or {}),
                "source": "builtin",
                "plugin_label": "",
            }
    return _BUILTIN_CACHE


def library() -> dict[str, dict[str, Any]]:
    """协议库 = 内置草稿 + 插件契约。同名时插件覆盖：后来者，也通常更具体。"""
    out = dict(_builtin_library())
    out.update(plugin_library())
    return out


def library_protocols() -> dict[str, dict[str, Any]]:
    """只要协议体（与 `presets()` 同构），供既有的查表逻辑直接替换。"""
    return {name: item["protocol"] for name, item in library().items()}


def params_of(name: str) -> dict[str, Any]:
    """这条协议要哪些参数：插件自带优先，内置靠 `PRESET_PARAMS`。

    为什么参数要跟着协议走：同一个 URL 形状下的字段名不同（`seconds` 在有的站是
    字符串、有的站是数字），参数声明与协议是一件事的两面，分开存必然漏一处。
    """
    entry = library().get(str(name or ""))
    return copy.deepcopy((entry or {}).get("params") or {})


# ---------------------------------------------------------------- A2A Fans 生图契约
#
# 2026-11-18 事故：a2afans 的连接在「模型接入」里 policy_id=openai-compatible
# （它的目录接口 /models 确实是 OpenAI 风格），一键添加就按 openai-chat 草稿写成
# /chat/completions —— 上游压根没这个端点，生成全 404。真相以官方 Skill 文档
# v1.0.0 与 GET /api/v1/images/models 为准：生图走 /images/generations?mode=async
# 提交，再轮询 /images/tasks/{task_id} 取 data[].url。
# 这里按 provider.base 的厂商域名纠正策略分流；别家厂商仍走原来的策略草稿。

# 上游文档给出的推荐尺寸：8 种比例 × 1K/2K/4K，全部是 16 的倍数、比例 1:3~3:1。
_A2A_SIZES: dict[str, dict[str, str]] = {
    "21:9": {"aspect_label": "21:9 · 超宽", "1K": "1456x624", "2K": "3024x1296", "4K": "3808x1632"},
    "16:9": {"aspect_label": "16:9 · 横屏", "1K": "1536x864", "2K": "2560x1440", "4K": "3840x2160"},
    "3:2":  {"aspect_label": "3:2 · 摄影", "1K": "1536x1024", "2K": "2496x1664", "4K": "3504x2336"},
    "4:3":  {"aspect_label": "4:3 · 方屏", "1K": "1344x1008", "2K": "2304x1728", "4K": "3264x2448"},
    "1:1":  {"aspect_label": "1:1 · 正方形", "1K": "1024x1024", "2K": "2048x2048", "4K": "2880x2880"},
    "3:4":  {"aspect_label": "3:4 · 竖幅", "1K": "1008x1344", "2K": "1728x2304", "4K": "2448x3264"},
    "2:3":  {"aspect_label": "2:3 · 竖幅", "1K": "1024x1536", "2K": "1664x2496", "4K": "2336x3504"},
    "9:16": {"aspect_label": "9:16 · 手机竖屏", "1K": "864x1536", "2K": "1440x2560", "4K": "2160x3840"},
}

# GET /api/v1/images/models 实测能力。未知型号走下面的保守默认值，不摆不支持的档。
_A2A_CAPS: dict[str, dict[str, list[str]]] = {
    "Image 2":                    {"tiers": ["1K", "2K", "4K"], "quality": ["auto", "low", "medium", "high"]},
    "Image 2.5 Sunburst":         {"tiers": ["1K", "2K", "4K"], "quality": ["auto", "low", "medium", "high", "xhigh", "max"]},
    "Image 2.6 Sunburst":         {"tiers": ["1K", "2K", "4K"], "quality": ["high", "max"]},
    "Image-2.5-Sunburst-原生API": {"tiers": ["4K"], "quality": ["auto", "low", "medium", "high", "xhigh", "max"]},
    "Image-2.6-Sunburst-原生API": {"tiers": ["1K", "2K", "4K"], "quality": ["auto", "low", "medium", "high", "xhigh", "max"]},
}


def is_a2a_fans_base(base: Any) -> bool:
    """这条连接是不是 A2A Fans 官方 OpenAPI（按 host，不按用户填的 label）。"""
    host = (urlsplit(str(base or "")).hostname or "").lower()
    return host == "a2afans.cn" or host.endswith(".a2afans.cn")


def a2a_image_contract(model_name: str) -> dict[str, Any]:
    """A2A Fans 生图型号的可跑契约：真实端点 + 异步轮询 + 分辨率/画质/张数参数。

    与「模型接入」页手填的协议完全同构，采纳后不需要用户再改一个字。分辨率走
    `resolution` 虚拟参数：外部 provider 的 resolution 在 gen_api.submit 里原样透传，
    前端凭 aspect_value / tier 渲成「比例 + 清晰度」双下拉，提交时写成上游的 size。
    """
    caps = _A2A_CAPS.get(str(model_name)) or {
        "tiers": ["1K", "2K", "4K"], "quality": ["auto", "low", "medium", "high"]}
    tiers = caps["tiers"]

    options: list[dict[str, Any]] = []
    for aspect, row in _A2A_SIZES.items():
        for tier in tiers:
            width, height = (int(part) for part in row[tier].split("x"))
            mp = round(width * height / 1_000_000, 2)
            options.append({
                "value": row[tier],
                "label": f"{width}×{height} · {aspect} · {mp}MP · {tier}",
                "aspect_value": aspect,
                "aspect_label": row["aspect_label"],
                "mp": mp,
                "mp_label": f"{mp}MP",
                "pixels": f"{width}×{height}",
                "tier": tier,
            })
    # 每个比例里最接近 1MP 的那档为推荐档：选了比例不该静默落到最贵的 4K。
    for aspect in _A2A_SIZES:
        group = [item for item in options if item["aspect_value"] == aspect]
        if group:
            min(group, key=lambda item: abs(item["mp"] - 1.0))["standard"] = True
    # 默认 1:1；型号只支持 4K 时也要落在正方形，而不是第一项的超宽幅。
    default_size = "1024x1024" if "1K" in tiers else next(
        item["value"] for item in options if item["aspect_value"] == "1:1")

    return {
        "protocol": {
            "version": VERSION,
            "submit": {
                "method": "POST",
                "path": "/images/generations?mode=async",
                "pathMode": "append",
                "headers": {},
                "bodyMode": "json",
                "body": {
                    "model": model_name,
                    "prompt": "{{prompt}}",
                    "size": "{{params.resolution}}",
                    "quality": "{{params.quality}}",
                    "n": "{{params.n}}",
                    "response_format": "url",
                },
            },
            "response": {
                "mode": "async",
                "taskId": "task_id",
                "urls": "data[].url",
                "status": {"path": "status", "success": ["succeeded"],
                           "pending": ["queued", "running", "processing"],
                           "failed": ["failed", "error", "canceled"]},
                "error": "error.message",
                "usage": "agt_cost",
            },
            "poll": {
                "method": "GET",
                "path": "/images/tasks/{{task_id}}",
                "pathMode": "append",
                "interval": 3,
                "backoff": 1.2,
                "maxInterval": 10,
                "maxWait": 900,
                "maxRetries": 8,
                "retryStatuses": [429, 500, 502, 503, 504],
            },
        },
        "params": {
            "prompt": {"label": "提示词", "type": "text", "default": ""},
            "resolution": {
                "label": "画面尺寸", "type": "select", "default": default_size,
                "hint": "1K / 2K / 4K 是上游计费档位；宽高均为 16 的倍数",
                "options": options,
            },
            "quality": {
                "label": "画质", "type": "select", "default": caps["quality"][0],
                "options": caps["quality"], "hint": "该型号实际支持的画质档",
            },
            "n": {
                "label": "出图张数", "type": "select", "default": 1,
                "options": [1, 2, 3, 4, 5], "hint": "按张数计费，最多 5 张",
            },
        },
    }


# `"*"` 兜底能覆盖的产物族。图像与视频共用「提交任务 → 轮询」这一套形状，中转站
# 常把它们合成一张表（`{"image": ..., "*": video}`），所以 `*` 在产物类之间兜得通。
# 文本走 `messages`、音频走音频帧，形状不同族：`*` 兜过去就是把只会 `/chat/completions`
# 的型号发到 `/contents/generations` —— 火山方舟的 glm / qwen / embedding 全系都这么
# 被套成 Seedance 视频过（2026-12-09，用户点 ModelArts 之外任何一个都 404）。
STAR_FAMILY = ("image", "video", "")


def _preset_for(provider: Any, capability: str = "", preset: str = "") -> str:
    """取这条连接该套哪份协议草稿。找不到返回空串（调用方回落到策略默认）。

    优先级：型号自己带的 → 连接按 `capability` 声明的 → `"*"`（仅同族产物）→
    空（= 策略默认）。

    为什么需要前两级：一家中转站常有几种形状不同的接口（`/v1/videos` 的成片在
    `metadata.url`，`/v1/video/generations` 的在 `data.result_url`），「一家一份
    草稿」表达不了这种差异。把选择写进数据（厂商预设 / 型号行），代码里就不必
    按厂商名或型号名分流——加一家只需加数据。

    为什么 `"*"` 要按族限制：兜底的本意是「产物类没单独声明时借同族那份」，不是
    「任何型号都借视频那份」。文本/音频型号借到视频契约的后果是静默用错端点，
    用户看到的是「404 地址或模型名不对」，而真正错的是我们给他套的协议。
    """
    table = library_protocols()
    name = str(preset or "").strip()
    if name in table:
        return name
    if isinstance(provider, dict):
        declared = provider.get("protocols")
        if isinstance(declared, dict):
            key = str(capability or "").strip().lower()
            if key and key in declared:
                name = str(declared.get(key) or "").strip()
                if name in table:
                    return name
            if key in STAR_FAMILY:
                name = str(declared.get("*") or "").strip()
                if name in table:
                    return name
    return ""


def starter_contract(policy_id: str, model_name: str, provider: Any = None,
                     capability: str = "", preset: str = "") -> dict[str, Any]:
    """给「目录采纳 / 向导登记」的型号一份能跑起来的最小契约：protocol + params。

    为什么必须有这个函数：以前采纳目录只写 id / 分类（`capability.declare`），
    protocol 和 params 都是空。于是应用库显示「0 参数」、详情页没有提示词框，
    一点运行就在 `build() -> validate({})` 处报「submit.path 不能为空」——
    登记进来的模型全是跑不起来的空壳（2026-11-16 a2afans 五个型号踩到）。

    这里按连接的策略取默认协议草稿，做两件预设没做的事：
      1. 把 `{{params.model}}` 烤成厂商目录里的真实型号名——上游不认我们的 id；
      2. 声明一个 `prompt` 参数，应用页才会渲染提示词框；openai-chat 草稿的
         `messages` 占位符换成用 `{{prompt}}` 的正文，否则提示词框填了也发不出去。

    2026-11-18 补：策略不能代表厂商的全部端点。A2A Fans 的目录接口是 OpenAI
    风格，但生图端点是 /images/generations；传进 provider（或它的 base）后按域名
    纠正分流，避免一键添加把已修好的生图模型再写回 /chat/completions。

    2026-12-01 补：`capability` / `preset` 两个入参让「型号级 / 能力级」的协议声明
    生效（见 `_preset_for`）。默认值不传时行为与以前完全一致。
    """
    provider_base = provider if isinstance(provider, str) else (
        (provider or {}).get("base") if isinstance(provider, dict) else "")
    cap = str(capability or "").strip().lower()
    table = library_protocols()
    # 型号级声明最准，压过一切域名/策略兜底：A2A 视频型号带自己的契约时
    # 绝不能再被域名规则套成生图契约（2026-12-23 P0）。
    if str(preset or "").strip() not in table and is_a2a_fans_base(provider_base) \
            and cap in ("", "image"):
        return a2a_image_contract(model_name)
    if str(preset or "").strip() not in table and is_a2a_fans_base(provider_base) \
            and cap in ("video", "text", "audio") \
            and not _preset_for(provider, cap, ""):
        # A2A 视频按系列分端点（minimax / magi-2 / seedance-2-5），没声明的
        # 新型号猜不出该打哪条；套通用 /v1/generate 只会静默 404。明确报错，
        # 让用户更新插件或手写协议，而不是落盘一个跑不起来的型号。
        raise ProtocolError(
            f"A2A Fans 型号 {model_name} 没有型号级协议声明，{cap} 端点按系列"
            "分开、猜不出来。请更新 A2A Fans 插件后再采纳，或在模型协议里"
            "按厂商文档手写 submit/poll 路径")
    fallback = str(((provider_policies.get(policy_id).get("protocol") or {})
                    .get("default") or ""))
    preset_name = _preset_for(provider, capability, preset) or fallback
    # 能力与策略默认错配时按能力改套，不许把图片型号套对话契约（生成时
    # error 只有 'task_id'，用户无从下手）、也不许把对话型号套媒体契约。
    # 只在「没拿到型号/连接级声明、落到策略默认」时纠正；声明了就尊重声明。
    if preset_name == fallback:
        if fallback == "openai-chat" and cap == "image":
            preset_name = "openai-image"
        elif fallback == "openai-chat" and cap == "video":
            preset_name = "videos-task"
        elif fallback == "openai-chat" and cap == "audio":
            raise ProtocolError(
                f"型号 {model_name} 是音频型号，但这条 OpenAI 兼容连接没有声明"
                "音频端点契约（/audio/speech 是二进制返回，通用契约接不住）。"
                "请改用厂商预置连接，或在模型协议里手写音频契约后再添加")
        elif fallback in ("rest-async", "rest-sync", "openai-videos") and cap == "text":
            preset_name = "openai-chat"
    preset = table.get(preset_name) or table.get(fallback)
    if not preset:
        return {"protocol": {}, "params": {}}
    if preset_name not in table:      # 声明了不存在的草稿：如实退回策略默认那份
        preset_name = fallback
    proto = copy.deepcopy(preset)
    body = ((proto.get("submit") or {}).get("body") or {})
    if isinstance(body, dict):
        for key, value in list(body.items()):
            if value == "{{params.model}}":
                body[key] = model_name
            elif value == "{{params.messages}}":
                # 目录型号是文生图/文生视频：提示词就是一条 user 消息。
                # 留着 {{params.messages}} 会因为没有这个参数被整段省略，请求体里
                # 只剩 model + stream，上游拿到空 messages 直接 400。
                body[key] = [{"role": "user", "content": "{{prompt}}"}]
    return {
        "protocol": proto,
        "params": {"prompt": {"label": "提示词", "type": "text", "default": ""},
                   **params_of(preset_name)},
    }
