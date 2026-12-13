# -*- coding: utf-8 -*-
"""命令行 agent 的提示词拼装：角色、工具围栏约定、每轮喂什么。

**为什么单独成模块**：这两件事与「怎么拉起进程」无关，却最常被改（说话方式、
围栏格式、首轮补不补历史）。放在一起，`cli_agent` 只留进程与协议。

两种用法对应两种进程形态：

* 一次性进程（``--print``）：系统提示与用户提示都是 argv 的一部分，
  所以 ``system_prompt(agent, context)`` 把画布上下文塞进系统提示；
* 常驻进程（``--input-format stream-json``）：系统提示在进程启动时定死，
  上下文每轮都可能变 —— 于是它改走 ``warm_text`` 里的用户消息。
"""
from __future__ import annotations

from typing import Any

from .. import agent_store

# 内置工具一律禁用：它们改的是磁盘与终端，改不了画布；放行只会让用户看到
# 「我改了文件」却什么都没发生。真正的工具通道是 agent-tool 围栏。
NO_TOOLS = ("Bash,BashOutput,KillShell,Read,Write,Edit,MultiEdit,NotebookEdit,"
            "Glob,Grep,WebFetch,WebSearch,Task,TodoWrite,ExitPlanMode")

TOOL_RULE = (
    "【工具调用规则】你没有文件、终端或网络工具，也不要尝试调用它们。"
    "需要操作画布时，只输出如下围栏，由画布前端执行：\n"
    "```agent-tool\n{\"tool\": \"工具名\", \"args\": {...}}\n```\n"
    "一次只发一个围栏，等结果回来再继续。"
    # 实测（2026-12-09）：不写这句它会先自言自语一段「我该用哪个工具 / 误用了什么协议」，
    # 那段会当正文打在用户眼前 —— 用户只关心画布改了什么。
    "不要把「打算用哪个工具」「协议名」写进回答；没有要紧的话就直接给围栏。"
)


def system_prompt(agent: dict[str, Any], context: str = "") -> str:
    """角色 + （一次性进程才带的）画布上下文 + 工具围栏约定。"""
    role = str(agent.get("system_prompt") or "").strip() or agent_store.DEFAULT_SYSTEM_PROMPT
    parts = [role]
    if context:
        parts.append("【当前画布上下文】\n" + context)
    parts.append(TOOL_RULE)
    return "\n\n".join(parts)


def prompt_text(message: str, history: list[dict[str, Any]] | None = None) -> str:
    """用户层：这轮的话 + 最近几轮对话（一次性进程没有会话记忆，只能这样补）。"""
    rows: list[str] = []
    for item in (history or [])[-12:]:
        role = str(item.get("role") or "").strip()
        body = str(item.get("content") or "").strip()
        if role in ("user", "assistant") and body:
            rows.append(("用户：" if role == "user" else "助手：") + body)
    rows.append("用户：" + str(message).strip())
    return "\n\n".join(rows)


def warm_text(message: str, history: list[dict[str, Any]] | None,
              context: str, first: bool) -> str:
    """常驻进程每轮喂进去的话。

    首轮补历史（新进程没有上下文），之后只发这一句 —— 进程自己记着前几轮。
    画布上下文**每轮都重贴**：它随画布状态变，钉在进程启动时的那一刻就会过期。
    """
    body = prompt_text(message, history) if first else "用户：" + str(message).strip()
    block = str(context or "").strip()
    return ("【当前画布上下文】\n" + block + "\n\n" + body) if block else body
