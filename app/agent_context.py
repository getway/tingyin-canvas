# -*- coding: utf-8 -*-
"""上下文预算：跟模型官方窗口对齐，不再自己拍一个字数上限。

为什么改
--------
旧版写死 ``DEFAULT_CONTEXT_CHARS = 24000``，附件正文再压到 1.6 万字。后果是：
用户拿一份 128K 窗口的模型（deepseek-chat、qwen-max、gpt-4o……）传两份 7000 字
的剧本，明明还剩十几万 token 的余量，助手却只读到前 14000 字，还在正文里写
「后面的没进上下文」——用户能看到的只有「它读一半就开始排分镜」。

主流桌面助手的做法是：窗口来自**模型元数据**（上游目录里
的 context_length，或内置模型表），预算 = 窗口 − 输出预留，历史与附件按这个
预算裁剪。这里照同一条口径：

  1. 上游目录给了窗口（OpenRouter 的 ``context_length``、vLLM 的
     ``max_model_len``、Mistral 的 ``max_context_length``……）就用它；
  2. 用户在这个模型上填了 ``context_window`` 就用用户的（自建网关、改名发布的
     模型只能靠人填）；
  3. 都没有才查内置窗口表（``workflows/_spec/model_windows.json``，数字对的是
     各家官方文档）——**型号名只在这份数据里**，本模块不含任何厂商/型号名字面量；
  4. 连名字都认不出，才用表里的 ``default`` —— 并且如实告诉用户「这是估的」。

为什么表在数据里
----------------
用户口径（2026-12-11）：核心代码只做通用需求，不写死；厂商差异写在插件/数据里。
这张表原来是一串 ``(("gpt-4.1", ...), 1047576, ...)`` 硬编码在本模块，加一家厂商
就要改主代码，与「分类不许认型号名」同一条规矩冲突。挪到 spec 后，加模型 = 编辑
一行 JSON；插件包也可以在 ``models[].context_window`` 里按文档写明（随采纳落库）。

单位换算
--------
这里拿不到厂商的 tokenizer，只能用保守的字符估算（中文约 1 token/字，英文
约 3.6 字/token）。所以预算以 **token** 为准、换算成 **字符** 给裁剪层用：
``chars_per_token()`` 按正文自身的语种比例算，不是全局常数。估算偏保守的方向
是「少发一点」，真顶穿了还有 ``chat_stream`` 的自动收缩兜底（见
``_is_context_overflow``）。
"""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from . import config, provider_store

SCHEMA = "model-windows/v1"
_CACHE: dict[str, dict] = {}

# 上游没给、名字也认不出时的窗口。32000 是自建网关（vLLM / Ollama / one-api）
# 最常见的默认值；比它更保守会让「明明能读 128K 的模型只读 3 万字」重现一遍。
DEFAULT_WINDOW = 32_000
MIN_WINDOW = 4_096

# 给回答留的 token：助手配置里填了 max_tokens 就用它；模型行声明了 max_output
# 就用那个；都没有按这个数留（主流模型单次输出上限多在 4K–16K）。
DEFAULT_RESERVE = 8_192
MIN_RESERVE = 1_024
MAX_RESERVE = 32_768

# 字符 / token。中英混排的经验值：中文 1 字≈1 token，英文 3.6 字符≈1 token，
# 混排落在 1.6 左右。只用于「token 预算 → 字符预算」的换算，单条文本的真实
# 比例由 `chars_per_token()` 现算。
DEFAULT_RATIO = 1.6
MIN_RATIO = 0.8
MAX_RATIO = 4.0

# 附件正文最多占预算的多少：其余要留给系统提示、工具协议、历史轮次和用户提问。
DOC_SHARE = 0.55
MIN_DOC_CHARS = 6_000

# 内置窗口表：**上游元数据与用户填写都不存在时**才查它（`workflows/_spec/model_windows.json`）。
# 型号名只在那份数据里；本模块不含任何厂商/型号名字面量（AGENTS §22）。
def windows_path() -> Path:
    return Path(config.WORKFLOW_DIR) / "_spec" / "model_windows.json"


def windows_spec() -> dict:
    """窗口表（按 mtime 失效缓存）；文件缺失/写坏时返回空表，只留 `default` 兜底。

    与 `gen_standard.spec()` 同一套写法：数据坏了不该让助手整条链路抛异常——
    最差退回一个保守的默认窗口，界面上标明「这是估的」。
    """
    path = windows_path()
    try:
        stamp = f"{path}:{path.stat().st_mtime_ns}"
    except OSError:
        return {"schema": SCHEMA, "families": []}
    if stamp not in _CACHE:
        try:
            with open(path, "r", encoding="utf-8") as handle:
                data = json.load(handle)
        except (OSError, ValueError):
            data = {}
        _CACHE.clear()
        _CACHE[stamp] = data if isinstance(data, dict) else {}
    return _CACHE[stamp]


def families() -> list[dict]:
    """登记过的窗口族，**顺序即优先级**（数据里长片段已经排前面）。"""
    out: list[dict] = []
    for raw in windows_spec().get("families") or []:
        if not isinstance(raw, dict):
            continue
        try:
            tokens = int(raw.get("tokens") or 0)
        except (TypeError, ValueError):
            continue
        match = [str(item).strip().lower() for item in (raw.get("match") or []) if str(item).strip()]
        if tokens > 0 and match:
            out.append({"match": match, "tokens": tokens,
                        "label": str(raw.get("label") or "%d token" % tokens)})
    return out


def default_window() -> int:
    """表里的 `default`；读不到就用模块常量。"""
    try:
        value = int(windows_spec().get("default") or 0)
    except (TypeError, ValueError):
        value = 0
    return value if value > 0 else DEFAULT_WINDOW


# 中日韩统一表意文字 + 假名 + 谚文：按 1 字 1 token 算（真实约 0.6–1，偏保守）。
_CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]")


def estimate_tokens(text: str) -> int:
    """文本大概多少 token（保守估）：CJK 一字 1 token，其余 3.6 字 1 token。

    为什么不用 len/2 这类粗数：中英混排的剧本里，一句中文的时间轴和一句英文的
    负面约束占的 token 差三倍，混在一起用同一个系数，会让「英文为主的稿子」
    白留一半余量、「中文为主的稿子」又超。
    """
    body = str(text or "")
    if not body:
        return 0
    cjk = len(_CJK_RE.findall(body))
    return int(cjk + (len(body) - cjk) / 3.6)


def chars_per_token(text: str) -> float:
    """这段文本里 1 token 大约几个字符（用来把 token 预算换成字数预算）。"""
    body = str(text or "")
    if len(body) < 40:
        return DEFAULT_RATIO
    tokens = estimate_tokens(body)
    if tokens <= 0:
        return DEFAULT_RATIO
    return max(MIN_RATIO, min(MAX_RATIO, len(body) / tokens))


def _k(tokens: int) -> str:
    """128000 → ``128K``；1048576 → ``1M``。"""
    value = int(tokens or 0)
    if value >= 1_000_000:
        return "%gM" % round(value / 1_000_000, 1)
    if value >= 1_000:
        return "%gK" % round(value / 1_000, 1)
    return str(value)


def _row_of(agent: dict[str, Any], model: str = "") -> tuple[dict[str, Any] | None, str]:
    """当前模型在「模型接入」里的那一行（含用户填的窗口），以及短名。

    不用 `openai_http._linked`：那个模块会反过来 import 本模块，模块级互相
    import 会在 app 启动顺序上埋雷；这里只需要读表，不需要任何凭据解析。
    """
    pid = str((agent or {}).get("provider_ref") or "").strip()
    if not pid:
        return None, str(model or "").strip()
    want = str(model or "").strip() or str((agent or {}).get("model_ref") or "")
    rows = provider_store.models(pid)
    for row in rows:
        rid = str(row.get("id") or "")
        short = rid.split("/", 1)[-1] if "/" in rid else rid
        if not want or want in (rid, short):
            return row, short
    return None, want


def _family_of(name: str) -> tuple[int, str] | None:
    """按型号名查窗口表（表在数据里，顺序即优先级）。"""
    text = str(name or "").strip().lower()
    if not text:
        return None
    for row in families():
        if any(item in text for item in row["match"]):
            return int(row["tokens"]), str(row["label"])
    return None


def window_of(agent: dict[str, Any], model: str = "") -> dict[str, Any]:
    """这个模型能装多少 token。返回 ``{tokens, source, label}``。

    source 是给界面看的「这个数字从哪来」，不许含糊：
      * ``model``   用户/目录/插件在模型接入里声明的（最可信）；
      * ``family``  窗口表按型号名认出来的（表在数据里，对的是官方文档）；
      * ``default`` 认不出，用表里的 ``default`` 估的（界面必须提示可覆盖）。
    """
    row, name = _row_of(agent, model)
    if row:
        try:
            declared = int(row.get("context_window") or 0)
        except (TypeError, ValueError):
            declared = 0
        if declared > 0:
            return {"tokens": declared, "source": "model", "label": "模型接入里填的窗口"}
    hit = _family_of(name)
    if hit:
        return {"tokens": int(hit[0]), "source": "family", "label": hit[1]}
    fallback = default_window()
    return {"tokens": fallback, "source": "default",
            "label": "认不出这个模型的窗口，按 %d token 估" % fallback}


def reserve_of(agent: dict[str, Any], row: dict[str, Any] | None,
               window: int) -> int:
    """给这一轮回答留多少 token。

    优先级：助手配置的 max_tokens（用户明确要的输出长度）→ 模型行声明的
    max_output → 默认。上限不超过窗口的四分之一：留太多等于白扔输入预算。
    """
    cap = max(MIN_RESERVE, min(MAX_RESERVE, int(window) // 4))
    for value in ((agent or {}).get("max_tokens"),
                  (row or {}).get("max_output")):
        try:
            want = int(value or 0)
        except (TypeError, ValueError):
            want = 0
        if want > 0:
            return max(MIN_RESERVE, min(want, cap))
    return max(MIN_RESERVE, min(DEFAULT_RESERVE, cap))


def budget(agent: dict[str, Any], model: str = "", sample: str = "") -> dict[str, Any]:
    """这一轮的输入预算。裁剪层只认这里的数字，不再有模块级常量。

    ``sample`` 是这轮真正要发出去的正文（消息 + 附件）。给了就按它自身的语种
    比例把 token 换成字符：中文 1 token≈1.1 字、英文≈3.6 字，用同一个系数会把
    英文稿子砍掉一半余量、中文稿子又撑爆窗口。不给才用 DEFAULT_RATIO 估。

    返回：
      window / window_label / window_source  窗口本身与来源
      reserve                                给回答留的 token
      tokens                                 可用的输入 token
      chars                                  换算成字符的输入预算
      ratio                                  这次用的「字符 / token」
      pinned                                 用户手填的 max_context_chars（0=没填）
      note                                   给界面的一句话
    """
    win = window_of(agent, model)
    row, _name = _row_of(agent, model)
    window = max(MIN_WINDOW, int(win["tokens"]))
    reserve = reserve_of(agent, row, window)
    tokens = max(MIN_WINDOW, window - reserve)
    ratio = chars_per_token(sample) if sample else DEFAULT_RATIO
    chars = int(tokens * ratio)
    try:
        pinned = int((agent or {}).get("max_context_chars") or 0)
    except (TypeError, ValueError):
        pinned = 0
    pinned = max(0, pinned)
    # 手填值只能更小，不能更大：填 40 万字配一个 32K 窗口，发出去必然被上游
    # 400 顶回来——那不是「尊重用户」，是让他白等一次失败。
    if pinned > 0:
        chars = min(chars, pinned)
    source = str(win["source"])
    note = {
        "model": "窗口来自模型接入里填的值",
        "family": "窗口按模型名对官方文档：%s" % win["label"],
        "default": "%s，可在 设置 → 模型接入 给模型填「上下文窗口」" % win["label"],
    }[source]
    if pinned > 0:
        note += "；手填了 %d 字上限，按更小的那个算" % pinned
    return {"window": window, "window_label": _k(window), "window_source": source,
            "window_note": str(win["label"]), "reserve": reserve, "tokens": tokens,
            "chars": chars, "ratio": round(ratio, 2), "pinned": pinned, "note": note}


def doc_chars(agent: dict[str, Any], model: str = "") -> int:
    """附件正文（docx / txt / 剧本）这一轮最多读多少字。

    以前是模块级常量 16000，跟模型窗口完全脱钩；现在按预算的 DOC_SHARE 算。

    这里**故意按最大字符/token 比（4.0）估**：读文件不花钱，读进来之后发不出去
    才是问题。真正卡住体积的是发送前的裁剪（`_fit_docs` 用正文自身的语种比例
    算预算）。反过来说，这里如果按 1.6 估，一份英文剧本会被「读的时候就砍掉」
    一半，而窗口其实还空着——那又回到了「自己给自己设上限」。
    """
    plan = budget(agent, model)
    return max(MIN_DOC_CHARS, int(plan["tokens"] * DOC_SHARE * MAX_RATIO))


def summary(agent: dict[str, Any], model: str = "") -> dict[str, Any]:
    """给前端的只读摘要（模型下拉旁边那行「窗口多大、预算多少」）。"""
    plan = budget(agent, model)
    return {"window": plan["window"], "window_text": plan["window_label"],
            "source": plan["window_source"], "source_note": plan["window_note"],
            "reserve": plan["reserve"], "budget_tokens": plan["tokens"],
            "budget_chars": plan["chars"], "pinned": plan["pinned"],
            "note": plan["note"]}
