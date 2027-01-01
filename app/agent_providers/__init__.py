# -*- coding: utf-8 -*-
"""AI 助手 provider 适配层。

每个 provider 只负责一件事：把一个 agent 配置 + 一段用户输入，变成
**逐段的正文增量**（``chat_stream``），外加一个连通性自检（``probe``）。
内置成员：``openai_http``、``codex_cli``、``cli_agent``；
扩展成员由 `app/ext` 注册表按 `agent_provider` 动态接入（如网页版助手）。
"""
from __future__ import annotations

from typing import Any, AsyncIterator

from .. import ext
from . import cli_agent, cli_models, local_tools, openai_http
from .openai_http import ProviderError, chat_stream, probe

PROVIDERS = {
    "openai-http": "openai_http",
    "openai_http": "openai_http",
    "codex-cli": "codex_cli",
    "codex_cli": "codex_cli",
    "cli-agent": "cli_agent",
    "cli_agent": "cli_agent",
}


def kind_of(agent: dict[str, Any]) -> str:
    kind = str(agent.get("type") or "openai-http").strip().lower()
    row = PROVIDERS.get(kind)
    if row:
        return row
    spec = ext.registry.agent_provider_for(kind)
    if spec is not None:
        return f"ext:{spec.name}"
    return ""


def supports(agent: dict[str, Any]) -> bool:
    return bool(kind_of(agent))


def is_prompt_only(agent: dict[str, Any]) -> bool:
    """该 provider 是否仅限画布提示词框使用（不可用于画布助手 / 任务台）。"""
    kind = kind_of(agent)
    if kind.startswith("ext:"):
        spec = ext.registry.agent_provider_for(str(agent.get("type") or ""))
        return bool(spec and spec.prompt_only)
    return False


async def stream(agent: dict[str, Any], message: str, history: list[dict[str, Any]] | None = None,
                 model: str = "", context: str = "",
                 permission: dict[str, Any] | None = None,
                 images: list[str] | None = None,
                 audios: list[str] | None = None,
                 session: str = "") -> AsyncIterator[str]:
    kind = kind_of(agent)
    if not kind:
        raw_type = str(agent.get("type") or "").strip()
        if raw_type.lower().endswith("-web"):
            raise ProviderError("网页版助手需要安装对应的本地扩展，当前未启用。"
                                "可安装扩展或换成 openai-http 接入 API。")
        raise ProviderError(f"未知的助手类型：{raw_type or '(空)'}，"
                            "支持 openai-http / cli-agent / codex-cli 或已安装的扩展助手")
    if kind == "openai_http":
        async for chunk in openai_http_stream(
                agent, message, history, model, context, permission, images, audios,
                canvas_id=session):
            yield chunk
        return
    if kind == "codex_cli":
        async for chunk in local_tools.codex_stream(agent, message, history, model, context):
            yield chunk
        return
    if kind == "cli_agent":
        async for chunk in cli_agent.stream(agent, message, history, model, context, session):
            yield chunk
        return
    if kind.startswith("ext:"):
        spec = ext.registry.agent_provider_for(str(agent.get("type") or ""))
        if spec is None:
            raise ProviderError(f"助手扩展已停用：{agent.get('type')}")
        async for chunk in spec.stream(
                agent, message, history, model, context, permission, images, audios):
            yield chunk
        return
    raise ProviderError(f"助手类型 {kind} 还没有实现")


async def openai_http_stream(agent: dict[str, Any], message: str,
                             history: list[dict[str, Any]] | None = None,
                             model: str = "", context: str = "",
                             permission: dict[str, Any] | None = None,
                             images: list[str] | None = None,
                             audios: list[str] | None = None,
                             canvas_id: str | None = None) -> AsyncIterator[str]:
    async for chunk in chat_stream(
            agent, message, history, model, context, permission, images, audios,
            canvas_id=canvas_id):
        yield chunk


async def test(agent: dict[str, Any], model: str = "") -> dict[str, Any]:
    kind = kind_of(agent)
    if not kind:
        return {"ok": False, "reason": f"未知的助手类型：{agent.get('type') or '(空)'}"}
    if kind == "codex_cli":
        return await local_tools.probe(agent, model)
    if kind == "cli_agent":
        return await cli_agent.probe(agent, model)
    if kind.startswith("ext:"):
        spec = ext.registry.agent_provider_for(str(agent.get("type") or ""))
        if spec is None:
            return {"ok": False, "reason": f"助手扩展已停用：{agent.get('type')}"}
        return await spec.test(agent, model)
    return await probe(agent, model)


DESCRIBERS = {"cli_agent": cli_agent.detect}
GUIDES = {"cli_agent": cli_agent.guide}

# 候选模型清单：默认由接口接法按「设置 → 模型接入」的目录算；进程型接法自己声明
# （本机 CLI 的是它 ``--help`` 里的清单，见 cli_models）。加一种接法在这里加一行。
MODEL_LISTS = {"cli_agent": cli_models.options, "codex_cli": cli_models.options}

# 不声明模型、由命令行自己挑默认档的接法：界面得有个说法，别显示成「未关联模型」。
MODEL_DEFAULTS = {"cli_agent": cli_models.default_label, "codex_cli": cli_models.default_label}


def describe(agent_type: str) -> dict[str, Any] | None:
    kind = kind_of({"type": agent_type})
    if kind.startswith("ext:"):
        spec = ext.registry.agent_provider_for(agent_type)
        return spec.describe(agent_type) if (spec and spec.describe) else None
    fn = DESCRIBERS.get(kind)
    return fn() if fn else None


def guide(agent_type: str) -> dict[str, Any] | None:
    kind = kind_of({"type": agent_type})
    if kind.startswith("ext:"):
        spec = ext.registry.agent_provider_for(agent_type)
        return spec.guide(agent_type) if (spec and spec.guide) else None
    fn = GUIDES.get(kind)
    return fn() if fn else None


def model_options(agent: dict[str, Any]) -> list[dict[str, Any]]:
    kind = kind_of(agent)
    if kind.startswith("ext:"):
        spec = ext.registry.agent_provider_for(str(agent.get("type") or ""))
        if spec and spec.model_options:
            return spec.model_options(agent)
    fn = MODEL_LISTS.get(kind)
    return fn(agent) if fn else openai_http.model_options(agent)


def default_model_label(agent: dict[str, Any]) -> str:
    kind = kind_of(agent)
    if kind.startswith("ext:"):
        spec = ext.registry.agent_provider_for(str(agent.get("type") or ""))
        if spec and spec.default_label:
            return spec.default_label(agent)
    fn = MODEL_DEFAULTS.get(kind)
    return fn(agent) if fn else ""


__all__ = [
    "PROVIDERS", "ProviderError", "default_model_label", "describe", "guide",
    "is_prompt_only", "kind_of", "model_options", "stream", "supports", "test",
]
