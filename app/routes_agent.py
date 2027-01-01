# -*- coding: utf-8 -*-
"""AI 助手侧栏的后端：配置、绑定、会话与对话通道。

这一层只做三件事：
1. 把 `app/agent_store.py` 的落盘结果按前端契约包成响应；
2. **守住 Key**：任何出口都不带 key 本体；
3. 把 provider 的正文增量边收边切，推成**结构化事件流**（阶段 2）。

事件协议在 `app/agent_protocol.py`：正文走 `type=text`，工具块一闭合就变成
`type=step`。切在服务端而不是浏览器，是因为工具卡片要在流式过程中就出现——
等整段回答结束再切，用户会有十几秒完全看不到进展（见该模块的模块注释）。

`text` 事件同时带一份 `choices[0].delta.content`，老前端不改也能跑。

注意 SSE 已经发出 200 之后就没法再用状态码报错了，所以 provider 失败要写成
一条 `data: {"type": "error", ...}` 再收尾——前端 `send()` 里会接住。
"""
from __future__ import annotations

import asyncio
import json
import time
from typing import Any

from fastapi import APIRouter, Body, HTTPException, Query, Request
from fastapi.responses import StreamingResponse

from . import agent_approval as approval
from . import agent_conduct
from . import agent_context
from . import agent_events
from . import agent_files
from . import agent_mentions
from . import agent_pipelines
from . import agent_protocol as proto
from . import agent_providers as providers
from .agent_providers import cli_models, cli_registry, cli_session, cli_warm
from . import agent_store
from . import agent_threads
from . import agent_vendors
from . import agent_vision
from . import canvas_store
from . import skill_packs
from . import comfy, diag, error_hints, procutil, tasks as task_store

router = APIRouter(tags=["agents"])

# 预热任务要留引用（asyncio 只持弱引用，任务可能被回收——表现为「偶尔才快」）。
_PREWARM_TASKS: set[asyncio.Task] = set()


def _public_or_404(agent_id: str) -> dict[str, Any]:
    agent = agent_store.get_agent(agent_id)
    if agent is None:
        raise HTTPException(status_code=404, detail=f"找不到助手 {agent_id}")
    return agent


def _raw_or_404(agent_id: str) -> dict[str, Any]:
    agent = agent_store.get_agent(agent_id, raw=True)
    if agent is None:
        raise HTTPException(status_code=404, detail=f"找不到助手 {agent_id}")
    return agent


@router.get("/api/agents")
def list_agents():
    return {"agents": [_with_model_options(a) for a in agent_store.list_agents()],
            "tools": agent_store.TOOL_GROUPS}


@router.get("/api/agents/vendors")
def list_agent_vendors():
    """「新建助手」的厂商卡：一家一条，带它支持的全部接法与计费口径。

    只读、纯数据（`app/agent_vendors.py` 合并厂商表与网页站点表）。放在服务端而
    不是页面 JS 里，是为了「加一家 = 加一条数据」——界面里不出现任何厂商 id、
    地址或域名，换厂商不用改前端。

    进程型接法（本机 CLI 这类）额外补两件：``status``（装没装、装在哪）与
    ``guide``（首次怎么弄：登录命令、安装命令、三步说明）。补在这一层而不是数据层，
    是因为它们取决于**这台机器**装的那一版，不该污染厂商表（那份表要能单独断言）。
    """
    data = agent_vendors.catalog()
    for card in data.get("vendors") or []:
        for mode in card.get("modes") or []:
            agent_type = str(mode.get("agent_type") or "")
            info = providers.describe(agent_type)
            if info:
                mode["status"] = info
            steps = providers.guide(agent_type)
            if steps:
                mode["guide"] = steps
            if mode.get("mode") == agent_vendors.MODE_CLI:
                mode["cli_catalog"] = _cli_catalog_payload()
    return data


def _cli_catalog_payload() -> list[dict[str, Any]]:
    """本机 CLI 清单 + 每条已装 CLI 的模型候选（读缓存 / 推荐值，不阻塞）。"""
    rows = cli_registry.catalog_with_status()
    for row in rows:
        opts = []
        if row["status"].get("found"):
            try:
                opts = cli_models.options({"type": "cli-agent", "cli_id": row["id"]})
            except Exception:                         # noqa: BLE001
                opts = []
        if not opts and row.get("suggested_models"):
            opts = [{"name": m, "id": m, "label": m} for m in row["suggested_models"]]
        row["model_options"] = opts
    return rows


@router.get("/api/agents/cli/catalog")
def list_cli_catalog():
    """实时重新扫描本机可用的 CLI 工具（Codex / Gemini / Claude / WorkBuddy / 自定义）。"""
    return {"clis": _cli_catalog_payload()}


@router.post("/api/agents/cli/launch")
def launch_cli_terminal(request: Request, payload: dict = Body(default={})):
    """在服务器本机打开终端跑白名单登录/安装命令（仅限回环访问，不接受任意命令串）。"""
    host = str((request.client.host if request.client else "") or "").strip().lower()
    if host not in ("127.0.0.1", "::1", "localhost", "testclient"):
        raise HTTPException(status_code=403, detail="一键打开本机终端只允许本机访问")
    cli_id = str(payload.get("cli_id") or "").strip().lower()
    action = str(payload.get("action") or "").strip().lower()
    prof = cli_registry.get_profile(cli_id)
    if not prof or prof["id"] == "custom":
        raise HTTPException(status_code=400, detail="不支持为这个 CLI 自动打开终端")
    if action not in ("login", "install"):
        raise HTTPException(status_code=400, detail="action 只能是 login 或 install")
    cmd = str(prof.get(action) or "").strip()
    if not cmd:
        raise HTTPException(status_code=400, detail=f"{prof['label']} 没有对应的 {action} 命令")
    if action == "login":
        # 弹终端去登录前先清掉可能带着旧未登录态的常驻 CLI 子进程，登录完立刻生效
        cli_session.shutdown()
        if prof.get("workbuddy_bundled"):
            st = cli_registry.resolve_exe("workbuddy")
            if st.get("found") and st.get("path"):
                cmd = f'"{st["path"]}"'
    ok = procutil.open_terminal(cmd)
    if not ok:
        raise HTTPException(status_code=500, detail=f"未能弹出系统终端，请手动运行：{cmd}")
    return {"ok": True, "command": cmd, "cli_id": cli_id, "action": action}


def _with_model_options(agent: dict[str, Any]) -> dict[str, Any]:
    """给前端补一份模型下拉（名字 + 模态标签）。

    为什么要补：`agent.models` 只在「手填模型名」的模式里有值；一旦关联了
    「设置 → 模型接入」，真实可用的模型名在 provider_store 里，前端拿到的是空
    列表 → 画布面板的模型下拉永远显示「（未设置模型）」，任务台干脆没有下拉。
    用户说的「这个模型怎么没有自己选择的地方」就是这一条。
    """
    row = dict(agent)
    try:
        options = providers.model_options(row)
    except Exception as exc:            # noqa: BLE001 - 下拉缺失不该打挂助手列表
        diag.note("agents.model_options", exc)
        options = []
    row["model_options"] = options
    label = providers.default_model_label(row)
    # 「自己挑默认档」的接法（本机 CLI 这类）不拿候选清单覆盖 `models`：那个字段是
    # **用户在设置里钉的那个模型**，覆盖了就等于替用户选了一个他还不知道的模型。
    if options and not label:
        row["models"] = [str(item.get("name") or "") for item in options]
    # 否则下拉里写着「未关联模型」，用户会以为这条配置没配完。
    row.setdefault("model_default_label", label)
    # 上下文窗口与预算由模型元数据决定（见 agent_context）：界面要能显示
    # 「这个模型窗口多大、正文能读多少字、这个数字从哪来」，否则用户只会看到
    # 稿子被截断，却不知道该去改哪一项。
    want = str(row.get("model_ref") or "")
    try:
        row["context"] = agent_context.summary(row, want)
    except Exception as exc:            # noqa: BLE001 - 摘要缺失不该打挂助手列表
        diag.note("agents.context_summary", exc)
        row["context"] = {}
    # 这条配置**还能不能跑**：站点被撤（豆包网页版 2026-12-13）或开源包剔了驱动之后，
    # 老配置仍在 agents.json 里。界面据此标「已停用 · 接法已移除」并且不再把它当候选，
    # 否则用户选到它才在对话里报「未知的助手类型」。
    row["supported"] = providers.supports(row)
    row["prompt_only"] = providers.is_prompt_only(row)
    return row


@router.post("/api/agents")
def create_agent(payload: dict = Body(default={})):
    try:
        agent = agent_store.upsert(payload)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"agent": agent}


@router.put("/api/agents/{agent_id}")
def update_agent(agent_id: str, payload: dict = Body(default={})):
    if not agent_store.get_agent(agent_id, raw=True):
        raise HTTPException(status_code=404, detail=f"找不到助手 {agent_id}")
    try:
        agent = agent_store.upsert(payload, agent_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"agent": agent}


# 必须在 `/api/agents/{agent_id}` 之前注册：FastAPI 按注册顺序匹配，
# 否则 DELETE /api/agents/events 会被当成「删一个 id 为 events 的助手」→ 404。
@router.delete("/api/agents/events")
def clear_events(canvas_id: str = Query("")):
    return {"ok": True, "removed": agent_events.clear(canvas_id)}


@router.delete("/api/agents/{agent_id}")
def delete_agent(agent_id: str):
    if not agent_store.get_agent(agent_id, raw=True):
        raise HTTPException(status_code=404, detail=f"找不到助手 {agent_id}")
    agent = agent_store.soft_delete(agent_id)
    return {"ok": True, "agent": agent}


@router.post("/api/agents/{agent_id}/test")
async def test_agent(agent_id: str, payload: dict = Body(default={})):
    agent = _raw_or_404(agent_id)
    model = str(payload.get("model") or "")
    result = await providers.test(agent, model)
    ok = bool(result.get("ok"))
    try:
        agent_store.mark_tested(agent_id, ok, result.get("model") or model)
    except KeyError:
        pass  # 测试期间被删掉的助手不影响本次结果回显
    return {"ok": ok, "latency_ms": int(result.get("latency_") or 0),
            "model": result.get("model") or "", "preview": result.get("preview") or "",
            "reason": result.get("reason") or "",
            "stages": result.get("stages"), "warning": result.get("warning") or "",
            "degraded": bool(result.get("degraded"))}


@router.post("/api/agents/test-draft")
async def test_agent_draft(payload: dict = Body(default={})):
    """未保存草稿的「测试连接」：按表单当前值发一句极短的话，不落盘、不建任务。

    新建助手时还没有 id，`/api/agents/{id}/test` 够不着；用户填完 Key 第一个
    动作往往就是点测试，静默没反应会被当成坏了。探测本身只读（一条 16 token
    的对话），也不写 tested_at——保存后的真实测试才算数。
    """
    model = str(payload.get("model") or "")
    # 温度/max_tokens 与保存后聊天同口径：草稿测绿、保存后因温度被拒
    # 就是测试与聊天不同形状的老病（sanitize 做三态收敛：留空=不发送）
    clean = agent_store.sanitize(payload)
    agent = {
        "id": "draft", "type": str(payload.get("type") or "openai-http"),
        "base_url": str(payload.get("base_url") or ""),
        "cli_id": str(payload.get("cli_id") or "").strip(),
        "exec": str(payload.get("exec") or "").strip(),
        "cli_args": str(payload.get("cli_args") or "").strip(),
        "models": [model] if model else [],
        "_key": str(payload.get("api_key") or ""),
        "temperature": clean.get("temperature"),
        "max_tokens": clean.get("max_tokens") or 0,
    }
    result = await providers.test(agent, model)
    ok = bool(result.get("ok"))
    return {"ok": ok, "latency_ms": int(result.get("latency_") or 0),
            "model": result.get("model") or model, "preview": result.get("preview") or "",
            "reason": result.get("reason") or "",
            "stages": result.get("stages"), "warning": result.get("warning") or "",
            "degraded": bool(result.get("degraded"))}


@router.post("/api/agents/test-draft")
async def test_agent_draft(payload: dict = Body(default={})):
    """未保存草稿的「测试连接」：按表单当前值发一句极短的话，不落盘、不建任务。

    新建助手时还没有 id，`/api/agents/{id}/test` 够不着；用户填完 Key 第一个
    动作往往就是点测试，静默没反应会被当成坏了。探测本身只读（一条 16 token
    的对话），也不写 tested_at——保存后的真实测试才算数。
    """
    model = str(payload.get("model") or "")
    agent = {
        "id": "draft", "type": str(payload.get("type") or "openai-http"),
        "base_url": str(payload.get("base_url") or ""),
        "models": [model] if model else [],
        "_key": str(payload.get("api_key") or ""),
    }
    result = await providers.test(agent, model)
    ok = bool(result.get("ok"))
    return {"ok": ok, "latency_ms": int(result.get("latency_") or 0),
            "model": result.get("model") or model, "preview": result.get("preview") or "",
            "reason": result.get("reason") or ""}


@router.get("/api/agents/state")
def get_state(canvas_id: str = Query(default="")):
    data = agent_store.state_for(canvas_id)
    agent_id = str(data.get("agent_id") or "")
    if canvas_id and agent_id:
        # 会话线程化之后，「上一轮对话」= 当前线程的消息，不再是唯一的 session
        box = agent_threads.list_threads(canvas_id, agent_id)
        data["threads"] = box["threads"]
        data["thread_id"] = box["current"]
        data["messages"] = agent_threads.load_messages(canvas_id, agent_id, box["current"])
    else:
        data["threads"] = []
        data["thread_id"] = ""
    data["agents"] = [_with_model_options(a) for a in (data.get("agents") or [])]
    return data


@router.post("/api/agents/bind")
def bind_agent(payload: dict = Body(default={})):
    canvas_id = str(payload.get("canvas_id") or "")
    agent_id = str(payload.get("agent_id") or "")
    try:
        return agent_store.bind(canvas_id, agent_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=f"找不到助手 {exc.args[0]}") from exc


@router.post("/api/agents/session")
def save_session(payload: dict = Body(default={})):
    canvas_id = str(payload.get("canvas_id") or "")
    agent_id = str(payload.get("agent_id") or "")
    thread_id = str(payload.get("thread_id") or "")
    messages = payload.get("messages") or []
    if not isinstance(messages, list):
        raise HTTPException(status_code=400, detail="messages 必须是数组")
    saved = agent_threads.save_messages(canvas_id, agent_id, messages, thread_id)
    # 首次会话（前端还没有线程 id）由 save_messages 内部建线程，这里把 id 交回去，
    # 前端才知道该往哪条线程里继续写。已有线程时它原样返回，多一次读不值得省。
    return {"ok": True, "saved": saved,
            "thread_id": agent_threads.current_id(canvas_id, agent_id)}


@router.post("/api/agents/session/clear")
def clear_session(payload: dict = Body(default={})):
    canvas_id = str(payload.get("canvas_id") or "")
    agent_id = str(payload.get("agent_id") or "")
    cleared = agent_threads.clear_all(canvas_id, agent_id)
    return {"ok": True, "cleared": cleared}


# ------------------------------- 会话线程 -------------------------------

def _thread_call(fn, *args, **kwargs):
    try:
        return fn(*args, **kwargs)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=f"找不到会话 {exc.args[0]}") from exc


@router.get("/api/agents/threads")
def list_threads(canvas_id: str = Query(""), agent_id: str = Query("")):
    return _thread_call(agent_threads.list_threads, canvas_id, agent_id)


@router.post("/api/agents/threads")
def create_thread(payload: dict = Body(default={})):
    return _thread_call(agent_threads.create, str(payload.get("canvas_id") or ""),
                        str(payload.get("agent_id") or ""), str(payload.get("title") or ""))


@router.post("/api/agents/threads/switch")
def switch_thread(payload: dict = Body(default={})):
    return _thread_call(agent_threads.switch, str(payload.get("canvas_id") or ""),
                        str(payload.get("agent_id") or ""), str(payload.get("thread_id") or ""))


@router.post("/api/agents/threads/rename")
def rename_thread(payload: dict = Body(default={})):
    return _thread_call(agent_threads.rename, str(payload.get("canvas_id") or ""),
                        str(payload.get("agent_id") or ""), str(payload.get("thread_id") or ""),
                        str(payload.get("title") or ""))


@router.post("/api/agents/threads/delete")
def delete_thread(payload: dict = Body(default={})):
    return _thread_call(agent_threads.delete, str(payload.get("canvas_id") or ""),
                        str(payload.get("agent_id") or ""), str(payload.get("thread_id") or ""))


@router.get("/api/agents/threads/messages")
def thread_messages(canvas_id: str = Query(""), agent_id: str = Query(""),
                    thread_id: str = Query("")):
    """取某条线程的消息。任务台在侧栏里点一下就切，不必再整页刷新。"""
    if not canvas_id or not agent_id or not thread_id:
        raise HTTPException(status_code=400, detail="canvas_id / agent_id / thread_id 都要给")
    rows = agent_threads.load_messages(canvas_id, agent_id, thread_id)
    return {"messages": rows, "thread_id": thread_id}


@router.get("/api/agents/threads/search")
def search_threads(q: str = Query(""), limit: int = Query(30)):
    """全局助手搜索框：跨全部画布找命中的消息，点结果直接跳到那条会话。"""
    return _thread_call(agent_threads.search, q, limit)


@router.get("/api/agents/threads/overview")
def threads_overview(limit: int = Query(20)):
    """任务台左栏数据：全部画布的会话，按画布分组。

    标题得在这里拼：会话只存了 `canvas::agent` 键，光靠 id 认不出是哪一摊事。
    画布被删了也照样列（title 回退成「已删除画布」）——会话历史不该跟着消失。
    """
    # 顺手清一次存量空壳（只删「一条消息都没有、也不是当前」的线程，不含用户数据）。
    # 干净时 `prune_all` 只读一遍就返回，不会白写文件；放在 overview 之前，
    # 这一屏列出来的就已经是清过的结果。
    _thread_call(agent_threads.prune_all)
    box = _thread_call(agent_threads.overview, max(1, min(int(limit or 20), 60)))
    try:
        canvases = {str(row.get("id")): row for row in canvas_store.list_canvases()}
    except Exception:  # noqa: BLE001  画布目录坏了不能把会话总览一起打挂
        canvases = {}
    agents = {str(row.get("id")): row for row in agent_store.list_agents(include_disabled=True)}
    for group in box.get("groups") or []:
        canvas = canvases.get(str(group.get("canvas_id"))) or {}
        agent = agents.get(str(group.get("agent_id"))) or {}
        group["canvas_title"] = str(canvas.get("title") or "已删除画布")
        group["canvas_icon"] = str(canvas.get("icon") or "🎬")
        group["canvas_missing"] = not canvas
        group["agent_name"] = str(agent.get("name") or "助手")
    return box


# ------------------------------- 运行日志 -------------------------------
# 全部用普通 def：里面是同步文件读写，放 async def 会卡事件循环（R7）。

@router.get("/api/agents/events")
def list_events(canvas_id: str = Query(""), level: str = Query(""), limit: int = Query(120)):
    return agent_events.list_events(canvas_id=canvas_id, level=level, limit=limit)


@router.post("/api/agents/events")
def add_event(payload: dict = Body(default={})):
    row = agent_events.record(
        level=str(payload.get("level") or "info"), kind=str(payload.get("kind") or "note"),
        text=str(payload.get("text") or ""), canvas_id=str(payload.get("canvas_id") or ""),
        tool=payload.get("tool"), ok=payload.get("ok"), ms=payload.get("ms"),
        detail=payload.get("detail"))
    return {"ok": True, "event": row}


def _log_chat(canvas_id: str, agent: dict[str, Any], started: float, chars: int, error: str) -> None:
    """把这一轮对话的结局写进运行日志（同步 IO，调用方负责扔线程池）。"""
    ms = int((time.time() - started) * 1000)
    name = str(agent.get("name") or agent.get("type") or "助手")
    if error:
        agent_events.record("error", "chat.error", f"{name} 回复失败：{error}",
                            canvas_id=canvas_id, ms=ms, agent=name)
    else:
        agent_events.record("info", "chat.done", f"{name} 回复完成（{chars} 字）",
                            canvas_id=canvas_id, ms=ms, agent=name)


def sse(obj: dict) -> bytes:
    # `data: ` 前缀不能省：前端 send() 是 `if (!line.startsWith('data:')) continue;`
    # 逐条跳过的，少了前缀整条流都会被静默丢弃——界面上就是一个字都不出来。
    return ("data: " + json.dumps(obj, ensure_ascii=False) + "\n\n").encode("utf-8")


def _pick_agent(agent_id: str, canvas_id: str) -> dict[str, Any]:
    """按 id 取；没给 id 就取本画布绑定的那个；再退而取第一个可用助手。

    全局助手在所有页面可唤起，非画布页没有 canvas_id 绑定——若此时不回退，
    用户在首页/应用页提问只会拿到 400，体验断裂。只有在「一个助手都没配」
    时才抛 400（保留原有语义，让管理界面提示先去配置）。
    """
    agent = agent_store.get_agent(agent_id, raw=True) if agent_id else None
    if agent is None and canvas_id:
        agent = agent_store.get_agent(agent_store.binding_of(canvas_id), raw=True)
    if agent is None:
        agent = _first_usable(agent_store.list_agents())   # 只取 enabled 且未删除的
    elif not providers.supports(agent):
        # 绑定/点名的是一个已经撤掉的接法：别把「未知的助手类型」
        # 丢给对话窗，换成一句能照着做的话。
        raise HTTPException(
            status_code=400,
            detail="这个助手的接法已移除（网页版已不在 AI 助手里提供），"
                   "到「设置 → AI 助手」换一个接口型助手或新建一个。",
        )
    elif providers.is_prompt_only(agent):
        raise HTTPException(
            status_code=400,
            detail="网页版大模型仅限画布提示词框（AI 扩写 / H3 适配 / 翻译 / 润色）使用，"
                   "画布助手请改用 OpenAI 接口或本机 CLI。",
        )
    if agent is None:
        raise HTTPException(
            status_code=400,
            detail="还没有配置可用的助手：到「设置 → AI 助手」选一家 LLM 厂商，"
                   "填 Key、拉取模型并点「测试」；测通后才会出现在对话下拉里。",
        )
    return agent


def _first_usable(rows: list[dict[str, Any]]) -> dict[str, Any] | None:
    """第一条**真能跑**的画布助手：跳过已移除或仅限提示词的接法。"""
    for item in rows or []:
        if providers.supports(item) and not providers.is_prompt_only(item):
            agent = agent_store.get_agent(str(item.get("id") or ""), raw=True)
            if agent is not None:
                return agent
    return None


def _with_tool_protocol(context: str, canvas_id: str, agent: dict | None = None) -> str:
    """把工具协议追加到画布上下文尾部，按本轮有没有 native tools 二选一。

    以前上下文只有「画布概览 + 节点清单」，模型从没收到过工具名与参数格式，只能
    凭先验猜。协议说明放在服务端拼，好处是唯一来源。

    二选一的判据在这里就能定：只有 openai-http 接法会下发 tools 参数
    （且助手没关 native_tools），其余接法（本机 CLI / 网页版 / codex）从不
    给函数清单，只发围栏版。条件式 dual 版已废弃——两套指令同框，模型会在
    函数调用与围栏之间摇摆、折中成 ```json 块（2026-11-23 现场）。
    上游中途拒绝 tools 时，provider 把 native 版整段换成围栏版再重发并
    发 notice（openai_http），不在这里预留条件句。
    """
    if not canvas_id:
        return context            # 非画布会话不该被工具协议污染
    if "【画布工具】" in context or "【画布工具协议】" in context \
            or "【工具调用规则】" in context:
        return context            # 前端自己塞过就不再叠加，省 token
    native = bool(agent) and providers.kind_of(agent) == "openai_http" \
        and agent.get("native_tools") is not False
    doc = proto.protocol_doc(agent_store.TOOL_GROUPS, native=native)
    return (context + "\n\n" + doc).strip() if context else doc

def _with_pipelines(context: str) -> str:
    """把「这台机器上定了哪几步、每步用哪家厂商」拼进上下文。

    不拼这一段，配置就只是设置页里的一张表：模型仍在自由发挥步骤名与引擎，
    用户在配置里换的厂商根本不会被读到。拼在工具协议之后，是因为它约束的是
    「按什么顺序做什么」，比单个工具的用法更靠后一层。
    """
    doc = agent_pipelines.context_doc()
    if not doc or agent_pipelines.CONTEXT_HEAD in context:
        return context
    return (context + "\n\n" + doc).strip() if context else doc


def _with_skill_packs(context: str) -> str:
    """把已装技能包的**索引**拼进上下文（正文不进上下文）。

    只给索引是刻意的：一份规则库动辄上百 KB，整段拼进去会把上下文撑爆，
    而截断的残稿比没有更糟。模型看到索引后用 skill.read 分页读原文。
    """
    doc = skill_packs.index_doc()
    if not doc or skill_packs.INDEX_HEAD in context:
        return context
    return (context + "\n\n" + doc).strip() if context else doc


def _has_images(attachments: Any) -> bool:
    """本轮附件里有没有图片（决定要不要提示「模型看不了图」）。

    类型判定走 `agent_files.kind_of`：上传接口对认不出的文件一律给
    `kind="file"`，只看 kind 的话「粘进来一张没有扩展名之外的图」会被当成
    「没有图片」→ 不挑视觉模型 → 图白传了，还不报错。
    """
    if not isinstance(attachments, list):
        return False
    return any(isinstance(item, dict) and agent_files.kind_of(item) == "image"
               for item in attachments)


def _attachment_digest(attachments: Any, plan: dict | None = None) -> str:
    """把聊天框上传的附件整理成模型能读的清单。

    图片/音频/视频本身是本地 `/assets/...` 地址，模型能不能拿到像素由
    `agent_vision` / `agent_files` 单独一条腿负责；这里始终留一份**文字清单**，
    这样即使附件没发出去（纯文本模型 / 上游拒收），助手也知道它的名字、类型和
    可引用地址，prompt.set 里要用哪个文件名不会瞎猜。

    `plan` 是 `agent_files.describe()` 的结果：每个附件后面接一句「正文已读入」
    「已抽 3 帧」「当前模型的接入配置里没勾音频，这段声音它听不到」。计划与清单
    必须同源——分两处写就会出现「清单说发了、其实没发」这种最难查的错。
    """
    if not isinstance(attachments, list) or not attachments:
        return ""
    notes = (plan or {}).get("notes") or {}
    lines = []
    for item in attachments[:12]:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or item.get("filename") or "附件")
        # 不信前端给的 kind：上传接口对 .docx 之类老记录里是 "file"，
        # 按后缀重判一次，清单和 describe() 的结论才不会各说一套。
        kind = agent_files.kind_of(item)
        url = str(item.get("url") or "")
        comfy = str(item.get("comfy_name") or "")
        size = int(item.get("size") or 0)
        bits = [f"- {name}（{kind}，{size} 字节）"]
        note = str(notes.get(name) or "")
        if note:
            bits.append(note)
        if url:
            bits.append(f"本地地址：{url}")
        if comfy:
            bits.append(f"ComfyUI 文件名：{comfy}")
        lines.append("  ".join(bits))
    return "【用户本次上传的附件】\n" + "\n".join(lines) if lines else ""


def _text_blocks(plan: dict | None) -> str:
    """文字 / 文档类附件的正文，原样贴进消息里。

    什么模型都吃文本，所以这一块**不看模型能力**：一个纯文本模型照样能读
    剧本 `.txt` / `.docx`，没有任何理由因为「不支持多模态」连正文都不给它。

    docx 走 `agent_files` 里的 XML 解析，不额外引依赖；`_read_text` 已经
    丢掉了排版标签，这里只负责按「〈文件名〉+ 正文」分段，让模型知道
    每一段出自哪份稿子 —— 提示词合集和剧本是两份完全不同的东西，
    混成一段它会拿分镜规则去当人物设定读。
    """
    rows = (plan or {}).get("texts") or []
    if not rows:
        return ""
    parts = ["【附件正文】（用户上传的文档 / 文字文件；超出本轮上下文预算的部分会被截断，截断处有说明）"]
    for name, body in rows:
        parts.append(f"〈{name}〉\n{body}")
    return "\n\n".join(parts)


def _compose_message(message: str, results: list, attachments: Any = None,
                     vision_note: str = "", switch_note: str = "",
                     refs: str = "", image_note: str = "",
                     plan: dict | None = None, marks: str = "") -> str:
    """把上一轮的工具结果整理成摘要，接在这次输入前面。

    只进这一轮输入、不进会话正文：用户翻记录时不该被一串花括号糊住，
    模型读「第 2 步失败：找不到节点」也比读嵌套 JSON 准。

    `refs` 是聊天框 `@` 点名的节点/素材清单（见 agent_mentions）。它排在上传
    附件前面：先给「说的是哪个对象」，再给「这次还传了什么」，模型读起来才是
    从指代到素材的顺序。`image_note` 必须紧跟 `refs` 之后 —— 它说的是「清单里
    哪几条有图、第几张对应第几条」，离得太远模型就对不上号了。

    `marks` 是聊天框 `/` 点名的技能（见 `skill_packs.skill_digest`）：只给
    pack + path，正文由模型自己 `skill.read` 分页读。排在附件之后、工具结果
    之前 —— 先知道「说的是什么、拿到了什么」，再知道「按哪套规则做」。
    """
    heads = [x for x in (switch_note, vision_note, refs, image_note,
                         _attachment_digest(attachments, plan),
                         _text_blocks(plan), marks) if x]
    digest = proto.result_digest(results)
    if digest:
        heads.append(digest)
    if heads:
        message = ("\n".join(heads) + ("\n\n" + message if message.strip() else "")).strip()
    if not message.strip():
        raise HTTPException(status_code=400, detail="消息是空的")
    return message


def _tally(event: dict, counts: dict) -> None:
    """chars 只算用户真正看得见的正文，工具块不算进日志。"""
    if event.get("type") == "step":
        counts["steps"] += 1
    elif event.get("type") == "text":
        counts["chars"] += len(str(event.get("delta") or ""))


def _media_round(agent: dict[str, Any], model: str, attachments: Any,
                 mentions: Any, shot: str = "") -> dict[str, Any]:
    """本轮给模型带什么附件：图片、视频抽帧、音频、文字正文，以及没带成的解释。

    四种来路：
      * 本轮上传的附件（图 / 视频 / 音频 / 文本）；
      * `@` 点名的图片节点 / 素材 —— 过去只发文字清单，于是用户 @ 了一个图片
        节点，助手仍回「我看不到图片内容，工具只返回元数据」。它没撒谎：
        `node.get` 的返回值里确实没有像素，而工具通道（OpenAI tool message）
        只能带文本。唯一能把像素送到模型眼前的位置就是**用户消息**。
      * 画布概览（`shot`）—— 前端按当前视口把卡片拼成的一张图，见
        `agent_vision.inline_image`。它补的是另一类盲区：模型知道「有 12 个
        节点」却不知道「这 12 个镜头长什么样、按什么顺序排」，用户说「这几个
        镜头风格不统一」时它只能猜。概览排在最后，不挤占用户亲手给的那几张。

    决定权交回模型声明（接入页勾的领域），不再只按名字猜：
      * 勾了「图片」→ 图片 + 视频抽的帧都发；
      * 勾了「音频」→ 音频按 input_audio 发；
      * 一个都没勾 → 一张也不发，但文本正文照读（那是能力无关心）。

    返回的字段直接喂 `_compose_message` 与 `chat_stream`：提示文案和附件必须由
    同一处决定，分开写就会出现「说了在看图、其实一张没发」这种最难查的错。
    """
    has_attach = _has_images(attachments)
    has_ref = agent_vision.has_ref_images(mentions)
    has_video = agent_files.has_videos(attachments)
    has_shot = bool(shot)
    out = {"model": model, "images": [], "audios": [], "switch_note": "",
           "vision_note": "", "image_note": "", "plan": {}}
    needs_vision = has_attach or has_ref or has_video or has_shot
    if not needs_vision:
        # 没有图也没有视频：不用为「看画面」换模型，文字与音频照旧按原模型的能力走
        out["plan"] = agent_files.describe(
            attachments, vision=False,
            audio=agent_vision.supports_audio(agent, model),
            budget=agent_context.doc_chars(agent, model))
        out["audios"] = [f"data:audio/{fmt};base64,{body}"
                         for _, body, fmt in out["plan"]["audios"]]
        return out

    picked, was = agent_vision.pick_model(agent, model)
    out["model"] = picked
    if was:
        out["switch_note"] = f"（本轮带了图片，已从 {was} 切到 {picked} 读图。）"
    vision = agent_vision.supports_images(agent, picked)
    out["plan"] = agent_files.describe(
        attachments, vision=vision, audio=agent_vision.supports_audio(agent, picked),
        budget=agent_context.doc_chars(agent, picked))
    out["audios"] = [f"data:audio/{fmt};base64,{body}"
                     for _, body, fmt in out["plan"]["audios"]]
    if not vision:
        # 纯文本模型：一张也不发，但必须明说，否则助手会对着清单硬编观后感。
        out["vision_note"] = agent_vision.text_only_note(agent, picked)
        return out
    # 顺序跟文字清单一致：`@` 引用的清单排在最前，所以它们的图也先占位；
    # 上传的附件图在正文里靠后，补剩下的名额。超上限时宁可丢附件图，也别丢
    # 用户亲手 @ 的那张 —— 他 @ 就是为了让模型看它。
    # 画布概览要单独占一个名额：不预留的话 4 张 @ 图刚好占满，概览永远发不出去，
    # 而界面上那个开关看起来就是坏的（用户只会觉得「开了没反应」）。
    reserve = 1 if has_shot else 0
    shots = agent_vision.build_ref_images(
        mentions, max(1, agent_vision.MAX_IMAGES - reserve))
    images = [data for _, data in shots]
    labels = [label for label, _ in shots]
    if has_attach:
        room = agent_vision.MAX_IMAGES - reserve - len(images)
        if room > 0:
            for label, data in agent_vision.build_labeled(attachments, room):
                images.append(data)
                labels.append(label)
    # 视频帧排在附件图之后：它代表的是「整段画面」，而用户亲手传的图更具体
    frames = out["plan"]["frames"]
    if frames:
        room = agent_vision.MAX_IMAGES + agent_files.MAX_FRAMES - reserve - len(images)
        for _name, label, data in frames[:max(0, room)]:
            images.append(data)
            labels.append(label)
    if has_shot:
        # 标签里必须写清「只覆盖视口」：否则模型会把这张概览当成整幅画布，
        # 用户问「第 20 个镜头」时它会很自信地说「画布上没有这个节点」。
        images.append(shot)
        labels.append("画布概览（用户当前视口内的卡片；视口外还有节点，需要时调 node.list）")
    if labels:
        # 不能用「清单第 N 条」来指代：清单里同时有视频节点时序号会和图片错位，
        # 模型就会把参考图 A 的脸写到节点 B 上 —— 这种错用户看不出来，只会觉得
        # 「生成的怎么不像」。所以每张图都直接标 id + 名字。
        out["image_note"] = (
            "【已附图片】共 %d 张图随本条消息附上，按顺序对应：%s。"
            "直接看图回答，不要再调 node.get 去要像素（工具只返回元数据，给不了图）。"
            % (len(images), "；".join(
                f"图{i + 1} → {label}" for i, label in enumerate(labels))))
    out["images"] = images
    return out


# 兼容老名字：单测与别处还按 `_vision_round` 找它，语义已经扩成「附件」了
_vision_round = _media_round


async def _event_stream(agent: dict[str, Any], message: str, history: list,
                        model: str, context: str, canvas_id: str,
                        permission: dict[str, Any] | None = None,
                        images: list[str] | None = None,
                        audios: list[str] | None = None):
    """边收边切，逐帧推出 text / step / done。"""
    started = time.time()
    counts = {"chars": 0, "steps": 0}
    parser = proto.ToolStreamParser()
    try:
        async for chunk in providers.stream(agent, message, history, model, context,
                                            permission, images, audios,
                                            session=canvas_id):
            for event in parser.feed(chunk):
                _tally(event, counts)
                yield sse(event)
        for event in parser.close():
            _tally(event, counts)
            yield sse(event)
        yield sse({"type": "done", "steps": counts["steps"]})
        await asyncio.to_thread(_log_chat, canvas_id, agent, started, counts["chars"], "")
    except providers.ProviderError as exc:
        # 200 已经发出去了：错误只能走流内的 error 事件，前端会就地报错
        await asyncio.to_thread(_log_chat, canvas_id, agent, started, counts["chars"], str(exc))
        yield sse({"type": "error", "error": str(exc)})


@router.get("/api/agents/syscheck")
def syscheck(limit: int = Query(default=3, ge=1, le=10)):
    """agent 自诊断：只读体检，facts + 有序问题清单（具体逻辑在 agent_syscheck）。"""
    from . import agent_syscheck
    return agent_syscheck.run(limit)


@router.post("/api/agents/prewarm")
async def prewarm_agent(payload: dict = Body(default={})):
    """打开助手面板时预建常驻会话：首轮首字 9.8s → 1.4s（实测，见 docs/CLI-AGENT.md）。

    只对「进程型接法」有意义：接口型助手的每一轮本来就没有进程启动成本，给它预热
    是白花一次调用，所以这里直接回 skipped，由前端忽略。
    """
    canvas_id = str(payload.get("canvas_id") or "")
    agent = _pick_agent(str(payload.get("agent_id") or ""), canvas_id)
    kind = providers.kind_of(agent)
    if kind != "cli_agent":
        return {"ok": True, "skipped": kind}
    task = asyncio.create_task(
        cli_warm.prewarm(agent, str(payload.get("model") or ""), canvas_id))
    # 任务要留引用：不留的话可能被 GC 掉，预热会半路消失（表现为「偶尔才快」）。
    _PREWARM_TASKS.add(task)
    task.add_done_callback(_PREWARM_TASKS.discard)
    return {"ok": True, "started": True}


@router.post("/api/agents/chat")
async def chat(payload: dict = Body(default={})):
    """一轮对话：结构化 SSE（正文增量 + 工具步骤 + 结束标记）。

    前端把 `context` 拼进来当系统提示词的一部分；`messages` 是它裁剪过的历史
    （最近 24 条）；`tool_results` 是上一轮在浏览器里执行完的步骤结果——
    工具改的是浏览器内存里的画布，服务端碰不到，所以执行权只能在前面，
    这里负责把结果整理成模型能读的摘要再续跑。
    """
    canvas_id = str(payload.get("canvas_id") or "")
    agent = _pick_agent(str(payload.get("agent_id") or ""), canvas_id)
    results = payload.get("tool_results") or []
    if not isinstance(results, list):
        results = []
    history = payload.get("messages") or []
    if not isinstance(history, list):
        history = []
    # 权限范围由前端交互层显式声明；不传则后端按老的自动执行路径走（向后兼容）。
    permission = payload.get("permission")
    if not isinstance(permission, dict):
        permission = None
    attachments = payload.get("attachments")
    mentions = payload.get("mentions")
    # 附件按模型声明决定怎么送：图/视频帧走 image_url，音频走 input_audio，
    # 文本永远读正文。送不出去的写进清单，免得助手对着清单硬编，用户还以为它看过。
    # `canvas_image` 是前端按当前视口现拼的画布概览（内联 data URL），和附件同一套
    # 视觉闸门：模型看不了图就一张都不发，并明说原因。
    shot = agent_vision.inline_image(payload.get("canvas_image"))
    sight = _media_round(agent, str(payload.get("model") or ""), attachments, mentions,
                         shot)
    text = _compose_message(str(payload.get("message") or ""), results, attachments,
                            sight["vision_note"], sight["switch_note"],
                            agent_mentions.digest(mentions), sight["image_note"],
                            sight["plan"],
                            skill_packs.skill_digest(payload.get("skills")))
    # 只读问答（宠物助理等）显式 tools:false：不注入工具协议/流程/技能包，
    # 也不下发 native tools。否则模型只发 step 工具调用不发正文，
    # 不执行工具的前端只能看到空回复（宠物「一问三不知」现场）。
    no_tools = payload.get("tools") is False or bool(payload.get("no_tools"))
    if no_tools:
        agent = {**agent, "native_tools": False}
        ctx = str(payload.get("context") or "")
    else:
        ctx = _with_tool_protocol(str(payload.get("context") or ""), canvas_id, agent)
        # 流程配置要读盘：放线程池，别在 async 里做同步 IO（R7）。
        ctx = await asyncio.to_thread(_with_pipelines, ctx)
        # 技能包索引也要读盘（列已装的包），同样放线程池。
        ctx = await asyncio.to_thread(_with_skill_packs, ctx)
    ctx = agent_conduct.apply_conduct(ctx)
    stream = _event_stream(agent, text, history, sight["model"],
                           ctx, canvas_id, permission, sight["images"], sight["audios"])
    return StreamingResponse(stream, media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache",
                                      "X-Accel-Buffering": "no"})


@router.post("/api/agents/approval")
async def resolve_approval(payload: dict = Body(default={})):
    """前端三按钮审批的回传口：accept / acceptForSession / decline。

    与 chat 的 SSE 是两条独立连接：chat 那条流在写工具处挂着等 Event，
    这个端点从另一个线程把决策写进审批表并唤醒它（见 agent_approval.decide）。
    内置本地代理的工具执行在本进程 / 浏览器，决策只在画布这一侧生效。
    """
    request_id = str(payload.get("request_id") or payload.get("requestId") or "")
    decision = str(payload.get("decision") or "").strip().lower()
    if not request_id:
        raise HTTPException(status_code=400, detail="缺少 request_id")
    result = approval.decide(request_id, decision)
    if not result.get("ok"):
        raise HTTPException(status_code=400, detail=str(result.get("reason") or "审批失败"))
    return {"ok": True, "decision": result["decision"], "tool": result.get("tool", "")}
