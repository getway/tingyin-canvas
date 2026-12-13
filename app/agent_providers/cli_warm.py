# -*- coding: utf-8 -*-
"""常驻会话的预热：在用户打字的那段时间里把进程和会话先建好。

为什么值得单独一个模块
----------------------
实测（2026-12-09，同一句「只回一个字」）：

* 新进程第一轮：首字 **9.82s**（其中进程启动约 3.8s，其余是会话初始化 + 模型首答）
* 同进程第二轮：首字 **1.33s**，收尾 1.48s

也就是说「第一次说话要等十秒」不是模型慢，是**这十秒恰好落在用户最在意的那一次
交互上**。把这一轮提前到用户打开面板时跑掉，用户真正开口时就是 1.4 秒。

只有真跑一轮才算预热完：只启动进程省不到那 6 秒。预热失败一律静默 —— 它是加速
手段，不该因为它出错挡住用户发消息。
"""
from __future__ import annotations

import os
from typing import Any

from .. import diag
from . import cli_session
from .cli_agent import (ENV_WARM, _WARM_OFF, _child_env, warm_command, warm_enabled,
                        warm_key)
from .openai_http import ProviderError

# 正在预热的键：同一会话被连点几次「打开面板」不要开一堆进程排队。
_WARMING: set[str] = set()
PREWARM_TIMEOUT = 90.0
PREWARM_PROMPT = "预热。只回一个字：好"
ENV_PREWARM = "TINGYIN_CLI_AGENT_PREWARM"


def prewarm_enabled() -> bool:
    """`TINGYIN_CLI_AGENT_PREWARM=0` 关掉：预热会花掉一次极小的模型调用。"""
    return str(os.environ.get(ENV_PREWARM, "1")).strip().lower() not in _WARM_OFF


async def prewarm(agent: dict[str, Any], model: str = "", session: str = "") -> dict[str, Any]:
    """建好（并跑热）该会话的常驻进程。返回 ``{"ok": bool, ...}``，从不抛异常。"""
    if not (warm_enabled() and prewarm_enabled()):
        return {"ok": False, "reason": "预热已关"}
    key = warm_key(agent, model, session)
    if key in _WARMING:
        return {"ok": True, "reason": "已经在预热"}
    _WARMING.add(key)
    try:
        box = await cli_session.acquire(key, warm_command(agent, model), _child_env())
        if box.history_sent:
            return {"ok": True, "reason": "已经是热的"}
        await box.turn(PREWARM_PROMPT, PREWARM_TIMEOUT)
        return {"ok": True, "warmed": True}
    except (cli_session.SessionGone, cli_session.SessionTimeout, ProviderError) as exc:
        diag.note("agents.cli_prewarm", detail=str(exc)[:200])
        return {"ok": False, "reason": str(exc)[:200]}
    except Exception as exc:                    # noqa: BLE001 - 预热不配把请求打挂
        diag.note("agents.cli_prewarm", detail=f"{type(exc).__name__}: {exc}"[:200])
        return {"ok": False, "reason": "预热失败"}
    finally:
        _WARMING.discard(key)


__all__ = ["ENV_PREWARM", "PREWARM_PROMPT", "prewarm", "prewarm_enabled"]
# ENV_WARM 只为让调用方少 import 一个模块；它本身定义在 cli_agent。
__all__.append("ENV_WARM")
