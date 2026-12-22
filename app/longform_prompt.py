# -*- coding: utf-8 -*-
"""长视频创建时的 AI 辅助：提示词扩写 + 拆分段提示词（可选开关）。

口径（2026-12-22 用户）：创建长视频节点时能填提示词，可选 AI 辅助——
开则用已配置的 AI 助手把一句话扩写成整片提示词并拆出逐段提示词，
关则原样使用。没配置 AI 时明确报未配置（前端给快速配置入口），
绝不假装扩写过；手动创建永远不被 AI 配置阻断。
"""
from __future__ import annotations

import asyncio
import json
import re
from typing import Any

from . import agent_store
from . import agent_providers as providers
from .agent_protocol import plain_text


class PromptAssistError(RuntimeError):
    """未配置 / 模型没填 / 模型返回不可用——文案直接给用户看。"""


def _pick() -> tuple[dict[str, Any], str]:
    rows = agent_store.list_agents()
    if not rows:
        raise PromptAssistError(
            "还没有配置 AI 助手：点「快速配置 AI」填 API 地址、Key 和模型，"
            "或关掉 AI 辅助手动创建")
    agent = agent_store.get_agent(str(rows[0].get("id") or ""), raw=True)
    if not agent:
        raise PromptAssistError("找不到可用的 AI 助手，请到 设置 → AI 助手 检查")
    models = providers.openai_http.models_of(agent)
    if not models:
        raise PromptAssistError(
            "这个 AI 助手还没填模型：点「快速配置 AI」补上模型，"
            "或关掉 AI 辅助手动创建")
    return agent, models[0]


def ai_status() -> dict[str, Any]:
    """创建对话框打开时查一次：配没配、用的哪个助手/模型（不回 Key）。"""
    try:
        agent, model = _pick()
    except PromptAssistError as exc:
        return {"configured": False, "agent_name": "", "model": "",
                "message": str(exc)}
    return {"configured": True,
            "agent_name": str(agent.get("name") or "AI 助手"),
            "model": model, "message": ""}


def _ask(prompt: str, segments: int) -> str:
    return (
        "你是长视频分段提示词助手。把用户的一句话扩写成一条无缝衔接长视频"
        "的整片提示词，并拆成逐段提示词：每段承接上一段结尾画面，人物、"
        "场景、光线保持一致，段与段之间动作连续。\n"
        f"段数：{segments} 段。只输出 JSON，不要解释："
        '{"prompt": "整片提示词", "segment_prompts": ["第1段", "第2段"]}\n'
        f"用户提示词：{prompt}")


async def _collect(agent: dict, ask: str, model: str) -> str:
    chunks: list[str] = []
    async for chunk in providers.stream(agent, ask, [], model, ""):
        text = plain_text(chunk)
        if text:
            chunks.append(text)
    return "".join(chunks)


def _parse(text: str, fallback: str) -> dict[str, Any]:
    """模型返回 JSON 就拆段；不是 JSON 就整段当扩写结果，不编造分段。"""
    raw = str(text or "").strip()
    m = re.search(r"\{.*\}", raw, re.S)
    if m:
        try:
            data = json.loads(m.group(0))
        except json.JSONDecodeError:
            data = None
        if isinstance(data, dict) and str(data.get("prompt") or "").strip():
            segs = [str(s).strip() for s in data.get("segment_prompts") or []
                    if str(s).strip()]
            return {"prompt": str(data["prompt"]).strip(),
                    "segment_prompts": segs}
    if not raw:
        raise PromptAssistError("AI 没有返回内容，请重试或关掉 AI 辅助手动创建")
    return {"prompt": raw, "segment_prompts": []}


def assist_prompt(prompt: str, segments: int = 6) -> dict[str, Any]:
    text = str(prompt or "").strip()
    if not text:
        raise PromptAssistError("先写一句提示词，AI 才能帮你扩写拆段")
    try:
        count = max(1, min(24, int(segments or 6)))
    except (TypeError, ValueError):
        count = 6
    agent, model = _pick()
    try:
        out = asyncio.run(_collect(agent, _ask(text, count), model))
    except PromptAssistError:
        raise
    except Exception as exc:  # noqa: BLE001 - 模型通道错误转人话
        raise PromptAssistError(
            f"AI 扩写失败：{exc}。可重试，或关掉 AI 辅助手动创建") from exc
    result = _parse(out, text)
    result["model"] = model
    result["agent_name"] = str(agent.get("name") or "AI 助手")
    return result
