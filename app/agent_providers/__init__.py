# -*- coding: utf-8 -*-
"""AI 助手 provider 适配层。

每个 provider 只负责一件事：把一个 agent 配置 + 一段用户输入，变成
**逐段的正文增量**（``chat_stream``），外加一个连通性自检（``probe``）。
上层（routes_agent）不认识 HTTP / JSONL / ACP 的区别——这是阶段 3/4 接
本地 CLI 与 ACP 时唯一的扩展点。

现有成员：
- ``openai_http``：OpenAI 兼容端点（DeepSeek / 通义 / 智谱 / Kimi / Ollama …）。
  画布的**内置本地代理**就是它：模型在远端或本机，工具循环与执行都在本进程 + 浏览器。
- ``codex_cli``：本机 Codex CLI（``codex exec --json``，不新增 npm 依赖）。
- ``cli_agent``：本机命令行 agent（``-p --output-format json``），**不给它工具**——
  画布工具在浏览器里执行，它只当大脑，按 ``agent-tool`` 围栏输出。
- ``deepseek_web``：本机已登录的网页（不用 Key，走账号额度）。类型名是 `<站点>-web`，
  具体站点在 `app/webchat/sites.py`——加一个网页站点不用加 provider。

约定：
- 失败一律抛 ``ProviderError``，message 直接回显给前端，必须写成人话。
- ``chat_stream`` 产出的就是最终要拼进 assistant 消息的正文，不要夹协议头。
"""
from __future__ import annotations

from typing import Any, AsyncIterator

from . import cli_agent, cli_models, local_tools
from . import openai_http
from .openai_http import ProviderError, chat_stream, probe

# 网页版助手（`<站点>-web`，含豆包 / DeepSeek 网页）靠 `app/webchat` 驱动浏览器，
# 开源包把那一套整个剔掉（见 app/edition.py）。缺了就把这一类接法摘掉，
# 其余 provider 一个不受影响 —— 一个可选 provider 不该把整个适配层拖下水。
try:
    from . import deepseek_web
except ImportError:
    deepseek_web = None

PROVIDERS = {
    "openai-http": "openai_http",
    "openai_http": "openai_http",
    "codex-cli": "codex_cli",
    "codex_cli": "codex_cli",
    "cli-agent": "cli_agent",
    "cli_agent": "cli_agent",
    "deepseek-web": "deepseek_web",
    "deepseek_web": "deepseek_web",
}
if deepseek_web is None:                # 开源包：把这两条映射摘掉，别指向 None
    PROVIDERS.pop("deepseek-web", None)
    PROVIDERS.pop("deepseek_web", None)


def kind_of(agent: dict[str, Any]) -> str:
    kind = str(agent.get("type") or "openai-http").strip().lower()
    row = PROVIDERS.get(kind)
    if row:
        return row
    # 开源包没有网页版驱动（deepseek_web 为 None）：`<站点>-web` 一律不认。
    # 不能只靠 `_web_sites()` 为空来挡 —— 站点表可能还在（比如只剔了驱动），
    # 那样这里会把一个 `-web` 类型解析到一个不存在的模块上。
    if deepseek_web is None:
        return ""
    # `<站点>-web`：站点表里的任意网页都走同一个驱动（chat.py 按 site 取选择器与
    # 请求路径）。加一个站点 = 在 app/webchat/sites.py 加一条数据，这里不用动。
    if kind.endswith("-web") and kind[:-4] in _web_sites():
        return "deepseek_web"
    return ""


def _web_sites() -> tuple[str, ...]:
    try:
        from ..webchat import sites as wc_sites

        return tuple(wc_sites.SITES)
    except Exception:                   # noqa: BLE001 - 站点表坏了只影响新类型，别打挂旧配置
        return ()


def supports(agent: dict[str, Any]) -> bool:
    return bool(kind_of(agent))


async def stream(agent: dict[str, Any], message: str, history: list[dict[str, Any]] | None = None,
                 model: str = "", context: str = "",
                 permission: dict[str, Any] | None = None,
                 images: list[str] | None = None,
                 audios: list[str] | None = None,
                 session: str = "") -> AsyncIterator[str]:
    kind = kind_of(agent)
    if not kind:
        if deepseek_web is None and str(agent.get("type") or "").lower().endswith("-web"):
            raise ProviderError("网页版助手（豆包 / DeepSeek 网页这类接法）仅内部版提供，"
                                "开源包不含这一套。换成 openai-http 接一个 API 就能用。")
        raise ProviderError(f"未知的助手类型：{agent.get('type') or '(空)'}，"
                            "支持 openai-http / cli-agent / codex-cli / <站点>-web")
    if kind == "openai_http":
        async for chunk in openai_http_stream(
                agent, message, history, model, context, permission, images, audios):
            yield chunk
        return
    if kind == "deepseek_web":
        async for chunk in deepseek_web.chat_stream(
                agent, message, history, model, context, permission, images, audios):
            yield chunk
        return
    if kind == "codex_cli":
        async for chunk in local_tools.codex_stream(agent, message, history, model, context):
            yield chunk
        return
    if kind == "cli_agent":
        # 与 codex 那条的区别：这条不给 CLI 工具，画布工具走 agent-tool 围栏。
        # `session` 传下去：常驻进程按会话隔离，不同画布不能共用一段上下文。
        async for chunk in cli_agent.stream(agent, message, history, model, context, session):
            yield chunk
        return
    raise ProviderError(f"助手类型 {kind} 还没有实现")


async def openai_http_stream(agent: dict[str, Any], message: str,
                             history: list[dict[str, Any]] | None = None,
                             model: str = "", context: str = "",
                             permission: dict[str, Any] | None = None,
                             images: list[str] | None = None,
                             audios: list[str] | None = None) -> AsyncIterator[str]:
    async for chunk in chat_stream(
            agent, message, history, model, context, permission, images, audios):
        yield chunk


async def test(agent: dict[str, Any], model: str = "") -> dict[str, Any]:
    kind = kind_of(agent)
    if not kind:
        return {"ok": False, "reason": f"未知的助手类型：{agent.get('type') or '(空)'}"}
    if kind == "codex_cli":
        return await local_tools.probe(agent, model)
    if kind == "cli_agent":
        return await cli_agent.probe(agent, model)
    if kind == "deepseek_web":
        return await deepseek_web.probe(agent, model)
    return await probe(agent, model)


# 进程型接法的「装没装、在哪」探针（只查文件，不启进程）。界面要用时来这里取，
# 厂商数据表（agent_vendors）保持纯数据 —— 加一种进程型接法在这里加一行。
DESCRIBERS = {"cli_agent": cli_agent.detect}

# 进程型接法的「首次使用怎么弄」：登录命令、安装命令、三步说明。与 DESCRIBERS 分开，
# 是因为「装没装」要每次现查，「怎么装」是稳定的文案——界面把两者并排显示，各取各的。
GUIDES = {"cli_agent": cli_agent.guide}

# 候选模型清单：默认由接口接法按「设置 → 模型接入」的目录算；进程型接法自己声明
# （本机 CLI 的是它 ``--help`` 里的清单，见 cli_models）。加一种接法在这里加一行。
MODEL_LISTS = {"cli_agent": cli_models.options}

# 不声明模型、由命令行自己挑默认档的接法：界面得有个说法，别显示成「未关联模型」。
MODEL_DEFAULTS = {"cli_agent": cli_models.default_label}


def describe(agent_type: str) -> dict[str, Any] | None:
    """按助手类型取运行状态；不是进程型接法就返回 None（卡片不出现这个字段）。"""
    fn = DESCRIBERS.get(kind_of({"type": agent_type}))
    return fn() if fn else None


def guide(agent_type: str) -> dict[str, Any] | None:
    """按助手类型取「首次使用指引」；声明了的接法才有，其余返回 None。"""
    fn = GUIDES.get(kind_of({"type": agent_type}))
    return fn() if fn else None


def model_options(agent: dict[str, Any]) -> list[dict[str, Any]]:
    """这条助手能选哪些模型：``{name, id, label, domains, domains_label, vision}``。

    候选清单只有这一处来源（前端一律读 ``model_options``），别再让每个入口自己拼。
    """
    fn = MODEL_LISTS.get(kind_of(agent))
    return fn(agent) if fn else openai_http.model_options(agent)


def default_model_label(agent: dict[str, Any]) -> str:
    """这条助手「什么都不选」时用的是哪个模型；接口型的返回空串（它有真实模型清单）。"""
    fn = MODEL_DEFAULTS.get(kind_of(agent))
    return fn(agent) if fn else ""


__all__ = ["ProviderError", "default_model_label", "describe", "kind_of", "model_options",
           "supports", "stream", "test"]
