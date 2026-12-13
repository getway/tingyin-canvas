# -*- coding: utf-8 -*-
"""助手行为的三块小补丁：行为准则、步骤落盘、结果截断。

为什么单独一个模块
------------------
`agent_protocol` / `agent_threads` / `routes_agent` 三个模块都已经超过体量基线
（R11：存量只许变短），而这三块都是 2026-12-13 现场之后补的 —— 那次现场是
画布 fa7f37…：整段对话全是「我先读一下…稍等」，工具结果下一轮就看不到了，
模型于是反复重读同一批文件，最后自己承认卡在循环里。

放进这个叶子模块，三个调用方各只多一行 import，自身一行都不涨。
本模块不 import 任何 app 模块 —— 保持叶子，import_lint 才不会多出环。
"""
from __future__ import annotations

import json
from typing import Any

CONDUCT_HEAD = "【助手行为准则】"

CONDUCT_RULES = (
    "1. 不要只说「我先读一下…稍等」就结束一轮：要么这一轮就发起工具调用，"
    "要么直接给结论或下一步。说了要读 / 要改某个对象，就必须在同一条回复里带上"
    "对应的工具块 —— 只说不做等于把活推给用户。已经读到的东西下一轮仍在上下文里，"
    "同一个工具 + 同一个入参不必重读；要读别的对象照常调用。",
    "2. 工具结果写着「已省略 / 已截断」时，用返回里的 next_cursor 续读，"
    "或缩小范围重取；不要原样重试同一个调用，也不要把节选当全文引用。",
    "3. 同一个目标连续两轮没有新进展就停下来：说清卡在哪、需要用户给什么。",
)


def apply_conduct(context: str) -> str:
    """把行为准则接在系统提示尾部；已经拼过就不再叠。"""
    if CONDUCT_HEAD in context:
        return context
    doc = CONDUCT_HEAD + "\n" + "\n".join(CONDUCT_RULES)
    return (context + "\n\n" + doc).strip() if context else doc


def clip_middle(text: str, limit: int) -> str:
    """长数据留头留尾：提示词、文件清单这类内容，尾部往往才是结论。"""
    if len(text) <= limit:
        return text
    head = limit * 6 // 10
    tail = max(1, limit - head)
    return text[:head] + "…（中间 %d 字已省略）…" % (len(text) - head - tail) + text[-tail:]


def clip_json(value: Any, limit: int) -> str:
    """步骤的入参 / 结果压成一行紧凑 JSON，超长截断并留标记。"""
    if value in (None, "", {}, []):
        return ""
    try:
        text = json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=str)
    except (TypeError, ValueError):
        text = str(value)
    return text[:limit] + ("…已截断" if len(text) > limit else "")


def clean_steps(steps: Any) -> list[dict[str, Any]]:
    """落盘的步骤：工具名 / 摘要 / 状态，再带一份入参与结果摘要。

    入参与结果以前不落盘，于是刷新之后（以及下一轮回喂模型时）助手只剩一句
    「我先读一下…」，既看不到它调了什么，也看不到返回了什么。
    """
    if not isinstance(steps, list) or not steps:
        return []
    out: list[dict[str, Any]] = []
    for step in steps[:40]:
        if not isinstance(step, dict):
            continue
        out.append({"tool": str(step.get("tool") or ""),
                    "brief": str(step.get("brief") or "")[:300],
                    "status": str(step.get("status") or ""),
                    "args": clip_json(step.get("args"), 300),
                    "result": clip_json(step.get("result"), 600)})
    return out
