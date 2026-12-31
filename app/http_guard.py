# -*- coding: utf-8 -*-
"""对外 HTTP 的公共守卫：把「踩过一次才知道」的判定收在一个地方。

这个模块只做纯函数，不发请求，方便单测逐条钉住。执行器（`model_protocol.py`）
与老适配器（`external_api.py`）都从这里取判定，避免两套写法各自长歪。

八条规矩，每条都对应一次真实翻车：

1. **HTTP 200 不等于成功。** 一堆中转站把限流、欠费、模型下线都塞进 200 的
   `{"error": {...}}`（或 `{"code": 40001, "msg": ...}`）里返回。只看状态码就会
   把失败当成功落盘，用户在任务中心看到「已完成」却没有产物。
2. **错误正文里会回显 Key。** 部分服务商的报错是
   `invalid api key: sk-abc...`，直接把请求头拼进了 message。抛错前必须脱敏。
3. **重定向会把凭据带去别人的域名。** `httpx` 默认跟随重定向时**会保留自定义头**，
   一个 302 就能把 `Authorization` 送到第三方。只有「无自定义头、无 query、无 body
   的 GET/HEAD」才允许跨源跳，其余一律拒绝；HTTPS 不许降级成 HTTP。
4. 异步任务取消后不得重新提交（执行器负责，见 `model_protocol` 注释）。
5. 目录刷新失败不能显示成成功（`provider_store.catalog_result` 负责）。
6. **余额查询失败不能显示 0。** `0` 是合法余额（余额真的用完了），
   失败必须返回 `None` 让前端显示「—」而不是「0 元」。
7. 同名型号不等于同一份合同：模型 id 必须带 provider 前缀（`provider_store` 负责）。
8. 上传缓存身份 = 内容指纹 + 连接身份 + 处理策略，三者任一变化就不能复用。
"""
from __future__ import annotations

import json
import re
from typing import Any
from urllib.parse import quote, quote_plus, urlsplit

# 这些头不许被静态配置覆盖：要么由运行时注入（Authorization），
# 要么由 httpx 自己算（Host/Content-Length），要么是安全边界（Origin/Cookie）。
FORBIDDEN_HEADERS = frozenset({
    "authorization", "proxy-authorization", "host", "origin", "referer",
    "cookie", "content-length", "connection", "transfer-encoding",
    "upgrade", "te", "trailer",
})

# 错误体里出现这些键就当失败，即使状态码是 200
ERROR_KEYS = ("error", "errors", "err", "fail_reason", "error_message")
# 有些服务商 200 + {"code": 40001}：code 非 0 且非 2xx 数字就算失败
CODE_KEYS = ("code", "errcode", "err_code", "status_code", "error_code")
SUCCESS_CODES = (0, 200, "0", "200", "success", "ok", "SUCCESS", "OK")

# 成本提示：只认「明确币种符号/代码 + 数字」，绝不把 code=403 当成金额。
COST_SYMBOLS = {"¥": "CNY", "￥": "CNY", "$": "USD", "€": "EUR"}
CURRENCY_SYMBOLS = {"CNY": "¥", "USD": "$", "EUR": "€"}


def currency_code(value: Any) -> str:
    """把币种收敛成代码：`¥` / `￥` / `RMB` → CNY，`$` → USD，`€` → EUR。

    上游写法不统一：文档写 `CNY`，实测有站点直接返符号（`currency: "¥"`）。
    不收敛的话 `format_cost` 会把「¥」当成未知币种，拼出「¥ 2.13」这种
    符号后面多一个空格的怪格式，等于把「这是哪种钱」又交回给用户去猜。
    """
    text = str(value or "").strip()
    if not text:
        return ""
    code = COST_SYMBOLS.get(text)
    if code:
        return code
    up = text.upper()
    return "CNY" if up == "RMB" else up
_AMOUNT_RE = re.compile(
    r"(?:(?P<sym>[¥￥$€])\s*(?P<v1>\d[\d,]*(?:\.\d+)?))"
    r"|(?:\b(?P<code>CNY|RMB|USD|EUR)\s*(?P<v2>\d[\d,]*(?:\.\d+)?)\b)",
    re.I,
)
_QUOTA_RE = re.compile(
    r"insufficient|quota|balance|available\s+to\s+start|held|余额|额度|欠费|预占",
    re.I,
)
COST_PARAM_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
COST_WHEN_OPS = ("min", "max", "eq", "ne", "in")

SK_LIKE = re.compile(r"\b(?:sk|pk|rk|xoxb|ghp|glpat)[-_][A-Za-z0-9_\-]{8,}\b")
BEARER_LIKE = re.compile(r"(?i)(bearer\s+)[A-Za-z0-9._\-]{12,}")


class GuardError(RuntimeError):
    """守卫判定为「不能继续」：message 直接给人看，必须写人话。"""


def scrub(text: Any, key: str = "") -> str:
    """脱敏：本次请求的 Key 做原文 / URL 编码 / 表单编码三重替换，再扫通用 Key 形态。

    为什么要三种编码：同一个 Key 可能出现在 `Authorization: Bearer sk-x`、
    `?api_key=sk%2Dx`（URL 编码）、`api_key=sk-x&...`（表单编码）三种位置，
    少一种就漏一种。通用形态（`sk-...`）兜住「别人家的 Key 也漏进来」的情况，
    与本次请求无关但同样不该出现在日志里。
    """
    out = str(text or "")
    raw = str(key or "").strip()
    if raw:
        for variant in {raw, quote(raw, safe=""), quote_plus(raw), quote(raw)}:
            if variant and variant in out:
                out = out.replace(variant, "***")
    out = BEARER_LIKE.sub(r"\1***", out)
    out = SK_LIKE.sub("***", out)
    return out


def _json_or_text(text: str, ctype: str = "") -> Any:
    """按内容判定而不是按 Content-Type：有些服务商把 json 标成 text/html。"""
    body = str(text or "").strip()
    if not body:
        return None
    if not body.startswith(("{", "[")):
        if "json" not in str(ctype or "").lower():
            return None
    try:
        return json.loads(body)
    except ValueError:
        return None


def body_error(text: str, ctype: str = "") -> str:
    """从响应体里认出「其实是错误」。认出就返回人话，认不出返回空串。

    只有这一层能在 200 的情况下把失败揪出来，所以宁可宽一点：
    多报一个「上游返回了错误体」也好过落盘标成功。
    """
    data = _json_or_text(text, ctype)
    if data is None:
        return ""
    if isinstance(data, list):
        return ""
    if not isinstance(data, dict):
        return ""
    for name in ERROR_KEYS:
        value = data.get(name)
        if isinstance(value, str) and value.strip():
            return value.strip()[:300]
        if isinstance(value, dict):
            inner = value.get("message") or value.get("msg") or value.get("detail")
            if isinstance(inner, str) and inner.strip():
                return inner.strip()[:300]
            return json.dumps(value, ensure_ascii=False)[:200]
        if isinstance(value, list) and value:
            return json.dumps(value, ensure_ascii=False)[:200]
    for name in CODE_KEYS:
        if name not in data:
            continue
        code = data.get(name)
        if code in SUCCESS_CODES or code in ("", None):
            continue
        if isinstance(code, int) and 200 <= code < 300:
            continue
        msg = data.get("msg") or data.get("message") or data.get("err_msg") or data.get("detail") or ""
        detail = str(msg).strip()[:200]
        return f"上游返回 code={code}{('：' + detail) if detail else ''}"
    # MiniMax 海螺形态：HTTP 200 + base_resp.status_code!=0 才是业务错误
    # （余额不足/参数错都这样回），只认顶层会报「没找到任务号」丢真因。
    base_resp = data.get("base_resp")
    if isinstance(base_resp, dict):
        code = base_resp.get("status_code")
        if code not in (None, 0, "0", 200, "200"):
            msg = str(base_resp.get("status_msg") or "").strip()[:200]
            return f"上游返回 status_code={code}{('：' + msg) if msg else ''}"
    # 明确的业务失败标记
    for name in ("success", "ok", "succeeded"):
        if data.get(name) is False:
            msg = data.get("msg") or data.get("message") or data.get("detail") or ""
            return str(msg).strip()[:200] or "上游返回 success=false"
    return ""


def _cost_amount(raw: Any) -> float | None:
    """只接受明确的数字；不把状态码、模型版本里的数字当金额。"""
    if isinstance(raw, bool) or raw is None:
        return None
    if isinstance(raw, (int, float)):
        value = float(raw)
    elif isinstance(raw, str):
        text = raw.strip().replace(",", "")
        if not re.fullmatch(r"\d+(?:\.\d+)?", text):
            return None
        value = float(text)
    else:
        return None
    if value < 0 or value > 1_000_000_000:
        return None
    return value


def _estimate_from_text(text: Any) -> dict[str, Any] | None:
    """从上游错误正文里抽「本次要留多少钱」，抽不到就返回 None。"""
    raw = str(text or "")
    hit = _AMOUNT_RE.search(raw)
    if not hit:
        return None
    amount_text = hit.group("v1") or hit.group("v2") or ""
    try:
        amount = float(amount_text.replace(",", ""))
    except ValueError:
        return None
    if amount <= 0 or amount > 1_000_000_000:
        return None
    currency = (hit.group("code") or "").upper()
    if currency == "RMB":
        currency = "CNY"
    if not currency:
        currency = COST_SYMBOLS.get(hit.group("sym") or "", "")
    quota = bool(_QUOTA_RE.search(raw))
    return {
        "amount": round(amount, 6),
        "currency": currency or "CNY",
        "unit": "次",
        "basis": "hold" if quota else "estimate",
        "source": "upstream_error",
        "note": ("上游要求账户可用余额至少；运行时预占，实际按用量结算" if quota
                 else "上游声明的本次费用"),
    }


def _normalize_cost_rule(raw: Any) -> dict[str, Any]:
    """一条计价规则：固定金额，可选按某个参数倍乘、可选条件。"""
    if not isinstance(raw, dict):
        raise ValueError("rules 每一项必须是对象")
    amount = _cost_amount(raw.get("amount"))
    if amount is None:
        raise ValueError("rules.amount 必须是明确数字")
    per = str(raw.get("per") or "").strip()
    if per and not COST_PARAM_RE.match(per):
        raise ValueError(f"rules.per 不合法：{per[:32]}")
    when = raw.get("when") or {}
    if not isinstance(when, dict) or len(when) > 8:
        raise ValueError("rules.when 必须是对象，最多 8 个条件")
    cond: dict[str, Any] = {}
    for key, value in when.items():
        name = str(key)
        if not COST_PARAM_RE.match(name):
            raise ValueError(f"rules.when 的键不合法：{name[:32]}")
        if isinstance(value, dict):
            ops: dict[str, Any] = {}
            for op_name, expected in value.items():
                op = str(op_name)
                if op not in COST_WHEN_OPS:
                    raise ValueError(f"rules.when.{name} 不支持的操作：{op[:16]}")
                if op == "in":
                    if not isinstance(expected, list) or len(expected) > 32:
                        raise ValueError(f"rules.when.{name}.in 必须是数组（最多 32 项）")
                elif isinstance(expected, bool) or not isinstance(expected, (int, float, str)):
                    raise ValueError(f"rules.when.{name}.{op} 必须是数字或字符串")
                ops[op] = expected
            if not ops:
                raise ValueError(f"rules.when.{name} 至少给一个操作")
            cond[name] = ops
        else:
            if isinstance(value, bool) or not isinstance(value, (int, float, str)):
                raise ValueError(f"rules.when.{name} 必须是数字、字符串或条件对象")
            cond[name] = value
    low = _cost_amount(raw.get("min_amount")) if raw.get("min_amount") is not None else None
    high = _cost_amount(raw.get("max_amount")) if raw.get("max_amount") is not None else None
    if low is not None and high is not None and low > high:
        raise ValueError("rules.min_amount 不能大于 max_amount")
    return {"amount": round(amount, 6), "per": per, "when": cond,
            "label": str(raw.get("label") or "")[:40],
            "min_amount": low, "max_amount": high}


def normalize_cost(raw: Any) -> dict[str, Any] | None:
    """插件 / 模型声明里的可选成本预估，统一成一张小字典。

    兼容三种写法：
      - `¥0.28/次` 字符串（固定金额）
      - `{amount, currency, unit, basis, source, note}`（固定金额）
      - `{currency, unit, rules:[{amount, per, when, label, min_amount, max_amount}]}`
        （按顺序匹配，第一条命中的规则生效）

    规则只做数据判定，不执行表达式；金额不是明确数字就报错，不让坏包静默变成“免费”。
    """
    if raw is None or raw == "":
        return None
    if isinstance(raw, str):
        est = _estimate_from_text(raw)
        return {**est, "rules": []} if est else None
    if not isinstance(raw, dict):
        return None
    est = _estimate_from_text(raw.get("text") or raw.get("hint") or raw.get("amount") or "")
    raw_rules = raw.get("rules")
    if raw_rules is not None:
        if not isinstance(raw_rules, list) or not 1 <= len(raw_rules) <= 24:
            raise ValueError("rules 必须是 1–24 项数组")
        rules = [_normalize_cost_rule(item) for item in raw_rules]
    else:
        rules = []
    amount = _cost_amount(raw.get("amount"))
    if amount is None and not rules:
        if not est:
            return None
        amount = float(est["amount"])
    currency = currency_code(raw.get("currency") or (est or {}).get("currency") or "")
    basis = str(raw.get("basis") or (est or {}).get("basis") or "estimate").lower()
    if basis not in ("estimate", "hold", "actual"):
        basis = "estimate"
    return {
        "amount": round(amount, 6) if amount is not None else None,
        "currency": currency or "CNY",
        "unit": str(raw.get("unit") or (est or {}).get("unit") or "次")[:24],
        "basis": basis,
        "source": str(raw.get("source") or (est or {}).get("source") or "declared")[:32],
        "note": str(raw.get("note") or (est or {}).get("note") or "")[:160],
        "rules": rules,
    }


def _cost_number(value: Any) -> float | None:
    """数字或纯数字字符串转 float；布尔、空串、带单位文本一律不认。"""
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str):
        text = value.strip().replace(",", "")
        if re.fullmatch(r"-?\d+(?:\.\d+)?", text):
            return float(text)
    return None


def _same_cost_value(left: Any, right: Any) -> bool:
    if isinstance(left, bool) or isinstance(right, bool):
        return left is right
    a, b = _cost_number(left), _cost_number(right)
    if a is not None and b is not None:
        return a == b
    return str(left) == str(right)


def _cost_rule_matches(rule: dict[str, Any], params: dict[str, Any],
                       allowed: set[str] | None) -> bool:
    for key, cond in (rule.get("when") or {}).items():
        if allowed is not None and key not in allowed:
            return False
        if key not in params:
            return False
        value = params[key]
        if not isinstance(cond, dict):
            if not _same_cost_value(value, cond):
                return False
            continue
        for op, expected in cond.items():
            if op == "in":
                if not any(_same_cost_value(value, item) for item in expected):
                    return False
                continue
            actual = _cost_number(value)
            want = _cost_number(expected)
            if actual is None or want is None:
                if not _same_cost_value(value, expected):
                    return False
            elif op == "min" and actual < want:
                return False
            elif op == "max" and actual > want:
                return False
            elif op == "eq" and actual != want:
                return False
            elif op == "ne" and actual == want:
                return False
    return True


def evaluate_cost(est: dict[str, Any] | None, params: dict[str, Any] | None = None,
                  allowed: set[str] | None = None) -> dict[str, Any] | None:
    """按声明的规则试算一次；不联网、不创建任务、不扣费。

    有 rules 时按顺序取第一条命中；无 rules 时退回固定金额。没命中返回 None，
    调用方据此显示「厂商未提供预估」，不能拿 0 冒充“免费”。
    """
    if not isinstance(est, dict):
        return None
    rules = est.get("rules") or []
    if not rules:
        if est.get("amount") is None:
            return None
        out = dict(est)
        out["matched"] = None
        out["label"] = ""
        out["text"] = format_cost(out)
        return out
    values = params if isinstance(params, dict) else {}
    for index, rule in enumerate(rules):
        if not _cost_rule_matches(rule, values, allowed):
            continue
        amount = float(rule["amount"])
        per = rule.get("per") or ""
        if per:
            if allowed is not None and per not in allowed:
                continue
            factor = _cost_number(values.get(per))
            if factor is None or factor <= 0:
                continue
            amount *= factor
        low, high = rule.get("min_amount"), rule.get("max_amount")
        if low is not None:
            amount = max(amount, float(low))
        if high is not None:
            amount = min(amount, float(high))
        out = {key: est.get(key) for key in ("currency", "unit", "basis", "source", "note")}
        out.update({"amount": round(amount, 6), "label": rule.get("label") or "",
                    "matched": index, "rule": rule})
        out["currency"] = out.get("currency") or "CNY"
        out["unit"] = out.get("unit") or "次"
        out["basis"] = out.get("basis") or "estimate"
        out["source"] = out.get("source") or "declared"
        out["text"] = format_cost(out)
        return out
    return None


def format_cost(est: dict[str, Any] | None) -> str:
    """给人看的一行：`¥0.28035 / 次`。金额去掉无意义的 trailing zero。"""
    if not isinstance(est, dict):
        return ""
    currency = currency_code(est.get("currency"))
    symbol = CURRENCY_SYMBOLS.get(currency, (currency + " " if currency else ""))
    amount = _cost_amount(est.get("amount"))
    if amount is None:
        return ""
    text = f"{amount:.6f}".rstrip("0").rstrip(".") or "0"
    unit = str(est.get("unit") or "").strip()
    return symbol + text + (f" / {unit}" if unit else "")


def cost_hint_of(text: Any) -> dict[str, Any] | None:
    """错误正文里的成本提示；给 check_response 与任务详情复用。"""
    return _estimate_from_text(text)


# 「这个账号没开通这个模型」的正文特征。这类报错**常以 404 回来**（模型名一个字没错、
# 路径也对，只是账号没开通），照状态码猜会写成「地址或模型名不对」，用户按这个提示去改
# 地址和型号，怎么改都还是 404 —— 2026-12-09 火山方舟 mini 实锤（正文原文
# `has not activated the model ... Please activate the model service`）。
# 判定只认正文字样，不认厂商：各家英文/中文说法不同，机制是同一个。
NOT_ACTIVATED_RX = re.compile(
    r"not\s+activated|has\s+not\s+been\s+activated|not\s+subscribed|"
    r"activate\s+the\s+model|model\s+service|"
    r"未开通|尚未开通|未启用该模型|开通该模型",
    re.IGNORECASE,
)


def check_response(status: int, text: str, ctype: str = "", key: str = "") -> str:
    """统一判定：返回空串表示成功，否则返回脱敏后的人话原因。

    调用约定：拿到响应先过这里，非空就直接失败，不要再看业务字段——
    否则「200 + 错误体」会在业务字段解析那一步变成「找不到 task_id」，
    用户看到的是一句莫名其妙的话，而不是上游真正说的原因。
    """
    def _with_hint(detail: str) -> str:
        """错误里带了明确金额时，顺手说清「这次要留多少钱」。"""
        if not detail or "本次需预占" in detail or "预估费用" in detail:
            return detail
        est = cost_hint_of(detail)
        shown = format_cost(est)
        if not shown:
            return detail
        if est and est.get("basis") == "hold":
            return detail + f"；本次需预占 {shown}（上游预占，实际按用量结算）"
        return detail + f"；预估费用 {shown}"

    if status >= 400:
        detail = body_error(text, ctype) or str(text or "").strip()[:160]
        # 「模型未开通」优先于状态码字面：404 不一定是地址/型号写错（见 NOT_ACTIVATED_RX）。
        # 403 也走这条——有的渠道把没开通的模型算成权限不足。
        hint = ("（这个账号还没开通该模型：到该渠道控制台的开通管理里开通，再回来重试）"
                if NOT_ACTIVATED_RX.search(detail or "") else
                {
                    400: "（请求参数被拒）",
                    401: "（Key 不对或已失效）",
                    403: "（Key 没有这个模型的权限）",
                    404: "（地址或模型名不对）",
                    413: "（请求体过大，多半是参考图太大）",
                    429: "（限流或额度不足）",
                    500: "（上游内部错误）",
                    502: "（上游网关错误）",
                    503: "（上游暂不可用）",
                    504: "（上游网关超时）",
                }.get(status, ""))
        return scrub(f"{status}{hint}{_with_hint(detail)}", key)
    return scrub(_with_hint(body_error(text, ctype)), key)


def redirect_allowed(method: str, url_from: str, url_to: str, *,
                     has_custom_headers: bool, has_query: bool, has_body: bool,
                     key: str = "") -> str:
    """能否跟随这次重定向。返回空串表示允许，否则返回拒绝原因。

    规则（宁可错杀）：
      - 只允许 GET/HEAD；
      - 不许有自定义头（Authorization 就在里面）、不许有 query（token 常在 query）、
        不许有 body；
      - HTTPS 不许降级到 HTTP；
      - 满足以上仍然只允许**同源**跳转，跨源一律拒绝。
    """
    verb = str(method or "GET").upper()
    if verb not in ("GET", "HEAD"):
        return f"拒绝跟随重定向：{verb} 请求带 body 或凭据"
    if has_custom_headers:
        return "拒绝跟随重定向：请求带了自定义头（可能包含凭据）"
    if has_query:
        return "拒绝跟随重定向：URL 带 query（token 可能在其中）"
    if has_body:
        return "拒绝跟随重定向：请求带 body"
    try:
        a, b = urlsplit(str(url_from or "")), urlsplit(str(url_to or ""))
    except ValueError:
        return "拒绝跟随重定向：地址不合法"
    if a.scheme == "https" and b.scheme != "https":
        return "拒绝跟随重定向：不允许 HTTPS 降级到 HTTP"
    if (a.scheme, a.netloc.lower()) != (b.scheme, b.netloc.lower()):
        return f"拒绝跨源重定向：{a.netloc or '?'} → {b.netloc or '?'}"
    return ""


def balance_of(raw: Any, path: str) -> dict[str, Any]:
    """余额解析：成功 `{"value": 12.5, "verified": True}`，失败 `value=None`。

    **失败绝不返回 0。** `0` 是有效余额，前端要能区分「真的没钱了」和
    「这次没查到」——两者对用户的动作完全不同（前者去充值，后者重试/查 Key）。
    """
    text = str(path or "").strip()
    if not text:
        return {"value": None, "verified": False, "reason": "未配置余额字段"}
    value = _walk(raw, text)
    if value is None:
        return {"value": None, "verified": False, "reason": "响应里没有余额字段"}
    if isinstance(value, bool):
        return {"value": None, "verified": False, "reason": "余额字段不是数字"}
    try:
        return {"value": float(value), "verified": True, "reason": ""}
    except (TypeError, ValueError):
        return {"value": None, "verified": False, "reason": f"余额字段不是数字：{str(value)[:40]}"}


def _walk(data: Any, path: str) -> Any:
    """按 `a.b.c` / `a.b[].c` / `a.b[0].c` 取值。

    `b[]` 只是「b 是数组」的书写标记：取到 list 后，后续部分对每个元素逐项取，
    结果是 list。少了这一支，`data.results[].url` 这种最常见的产物路径会永远
    解析成 None——表现为「任务明明成功了，却说产物地址为空」。

    `b[0]` 是取数组第 n 个（chat 契约的 `choices[0].message.content` 就是
    这种写法）；不支持它时文本模型回填恒为空、任务还标成功。
    """
    # 路径拆成 token 串：名字是 str，[n] 是 int，[] 标记直接丢弃。
    tokens: list[Any] = []
    for part in [p for p in str(path or "").split(".") if p]:
        match = re.fullmatch(r"([^\[\]]*)((?:\[\d*\])*)", part)
        if not match:                       # 怪写法（如 a[x]）按原样当 key
            tokens.append(part)
            continue
        if match.group(1):
            tokens.append(match.group(1))
        tokens.extend(int(n) for n in re.findall(r"\[(\d+)\]", match.group(2)))
    cur = data
    for token in tokens:
        if isinstance(token, int):
            if isinstance(cur, list) and token < len(cur):
                cur = cur[token]
            else:
                return None
        elif isinstance(cur, dict):
            cur = cur.get(token)
        elif isinstance(cur, list):
            if token.isdigit() and int(token) < len(cur):
                cur = cur[int(token)]
            else:
                cur = [x.get(token) if isinstance(x, dict) else None for x in cur]
        else:
            return None
    return cur


def upload_identity(content_digest: str, provider_id: str, policy_id: str,
                    ref_style: str = "") -> str:
    """上传缓存的身份串。三者任一变化就必须重新上传，不能复用旧 URL。

    踩过的坑：同一个文件先按「URL 形态」传给了 A 家，改成 base64 后仍命中缓存，
    结果 B 家收到一个它访问不到的 http 链接，报「图片打不开」。
    """
    return "|".join([str(content_digest or ""), str(provider_id or ""),
                     str(policy_id or ""), str(ref_style or "")])
