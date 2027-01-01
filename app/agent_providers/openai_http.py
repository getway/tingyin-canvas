# -*- coding: utf-8 -*-
"""OpenAI 兼容 HTTP provider：画布 AI 助手的第一个可用 provider。

为什么先做它：现有前端 `canvas-agent.js` 已经在按 OpenAI 形状解析 SSE
（``obj.choices[0].delta.content``），先把这条链路跑通，现有界面不用改一行就能聊。

后面要接本地 agent（Codex CLI 的 JSONL、ACP 的 JSON-RPC）时，照着
``AGENT_TOOL_PROTOCOL`` + ``chat_stream`` 的签名再写一个同形状的 provider 即可：
上层只认「逐段 yield 文本 + 抛 ProviderError」，不关心对面是 HTTP 还是子进程。

工具调用这一版（2026-11-20 起）走原生 function calling：画布工具
（`agent_canvas_tools`）+ 服务端工具（`agent_server_tools`）一起下发给模型，
服务端按名字分流——画布工具转 step 交浏览器执行，服务端工具自己跑。
上游不认 `tools` 参数（400/404/422 且不是温度/上下文类错误）时退回正文
` ```agent-tool {…} ``` ` 文本协议，并发 notice 事件明说已降级，不静默。
工具名下发时换成下划线版（严格网关不收点号），回包映射回点号协议名。"""
from __future__ import annotations

import asyncio
import ipaddress
import json
import time
from typing import Any, AsyncIterator

import httpx

from urllib.parse import urlencode, urlparse, urlunsplit

from . import openai_http_tools
from .. import agent_approval as approval
from .. import agent_canvas_tools as canvas_tools
from .. import agent_context
from .. import agent_protocol as proto
from .. import agent_server_tools as server_tools
from .. import agent_store
from .. import domains as domains_mod
from .. import provider_store
from .. import proxy_env

_ORIG_ASYNC_CLIENT = httpx.AsyncClient

CONNECT_TIMEOUT = 10.0
READ_TIMEOUT = 120.0

# 上游真报「上下文超限」时最多收缩几次重发。两次足够：估的是字符→token 的
# 保守值，真实窗口只可能比估算更大，不会差一个数量级；第三次还超就说明是
# 模型本身的问题，继续缩只会让用户等到一句「读不全」。
MAX_SHRINK = 2
MIN_ATTEMPT_CHARS = 4_000     # 再小就装不下系统提示 + 用户那句话了

# 各家「上下文超限」的报错措辞（400 / 413 都可能）。命中才收缩重发，
# 其它 400 照旧原样报错——把「Key 不对」也当成超限去重试，只会浪费用户时间。
_OVERFLOW_HINTS = ("context length", "context_length", "context window",
                   "maximum context", "too many tokens", "reduce the length",
                   "prompt is too long", "input is too long", "exceeds the maximum",
                   "上下文长度", "超出上下文", "token 数量")

# 原生 function calling 的工具循环上限：每轮都要走一次完整请求，
# 5 轮足够「skill_search → skill_read(多页) → 体检/查目录 → 出确认卡或建画布」；
# 再多就该让用户说话了。
MAX_TOOL_ROUNDS = 5

# 不依赖「当前页面挂了画布」也能执行的工具（非画布页如 /studio / 资产库 只下发这批
# 外加 server_tools，避免模型反复调 canvas_stats / node_create 撞「当前页面没有画布」）。
NON_CANVAS_TOOLS = frozenset({
    "ui.ask", "h3.lint", "skill.files", "skill.read", "canvas.create",
})

# 非画布页附加提示：说清当前没有画布，要建画布直接调 canvas_create，页面会自动接管跳转。
NO_CANVAS_HINT = (
    "【当前页面状态】当前页面不是分镜台画布页（没有挂载画布），节点类工具（node_create / "
    "flow_batch / canvas_stats 等）在本页不可用，所以没有下发。需要建画布并进入分镜台继续"
    "建节点或生成时，直接调用 canvas_create(title=...) 新建画布——建好后页面会自动带着当前对话"
    "切进新画布并继续执行，不需要让用户手动去界面点击。需要确认规格请用 ui_ask，"
    "需要读技能包规则请用 skill_search / skill_files / skill_read。"
)

# 带 tools 时必须盖掉正文协议那句「只输出 agent-tool 围栏」：模型会把围栏名
# 当成函数名去调（2026-11-23 现场：连调三次 agent-tool，全被服务端拒掉）。
NATIVE_HINT = (
    "【这一轮的工具调用方式】画布工具与服务端工具都已作为函数（tools）直接提供"
    "（函数名是点号协议名的下划线版，如 node_create）：要做事就直接发起函数调用。"
    "**不要**输出 ```agent-tool 代码块，也不要调用名为 agent-tool 的函数——"
    "那是给不支持函数调用的运行环境准备的文本协议，当前不适用。"
    "更不要在正文里贴 ```json 代码块或裸 JSON 的工具调用：那不会被执行，"
    "用户只会看到一堆花括号，你也不会拿到工具结果继续作答。"
)

# tools 被上游拒绝、降级为文本协议时给用户看的说明（notice 事件，前端可见展示）。
TOOLS_DEGRADED_NOTICE = (
    "这个模型/网关不接受函数调用（tools），已降级为文本协议继续："
    "工具调用能力受限，可能不如原生模式稳定。换一个支持 tools 的模型可恢复。"
)

# 这些 400 不是 tools 的问题：剥掉 tools 重发只会把真错误盖住，必须原样报错。
_NON_TOOLS_HINTS = ("temperature", "top_p", "max_tokens", "max tokens",
                    "max_completion_tokens") + _OVERFLOW_HINTS


def temperature_of(agent: dict[str, Any], default: float | None = 0.7) -> float | None:
    """助手配置的温度三态：未设 → default；显式 None/空串 → None（不发）；
    0 是合法值原样返回（旧写法 `or 0.7` 会把 0 偷换成 0.7）。"""
    if "temperature" not in agent:
        return default
    value = agent.get("temperature")
    if value is None or (isinstance(value, str) and not value.strip()):
        return None
    if isinstance(value, bool):
        return default
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _wire_tools(tools: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """下发形状：函数名点号 → 下划线（node.create → node_create）。

    严格网关对函数名只收 [a-zA-Z0-9_-]，点号直接 400。内部清单保持点号
    协议名，回包经 `proto.normalize_tool_name` 映射回来，执行端无感。
    """
    out = []
    for row in tools:
        fn = dict(row.get("function") or {})
        fn["name"] = str(fn.get("name") or "").replace(".", "_")
        out.append({**row, "function": fn})
    return out


def _tools_rejected(status: int, body: str) -> bool:
    """这次失败是不是「上游不接受 tools」：400/404/422 都算，
    但温度/上下文/max_tokens 类错误先排除——那是参数问题，降级救不了。"""
    if status not in (400, 404, 422):
        return False
    text = str(body or "").lower()
    return not any(hint in text for hint in _NON_TOOLS_HINTS)


def _fence_system(system: str) -> str:
    """降级时把系统提示里的 native 协议说明整段换成围栏版。

    留着 native 版那句「不要输出围栏」，这一轮就既没有 tools 参数、又被
    明令禁止用围栏——两条腿都被砍（2026-12-07 现场）。上下文里没有协议
    说明时（非画布会话）直接补一份围栏版，模型才知道怎么调工具。
    """
    fence = proto.protocol_doc(agent_store.TOOL_GROUPS, native=False)
    native = proto.protocol_doc(agent_store.TOOL_GROUPS, native=True)
    if native in system:
        return system.replace(native, fence)
    if NATIVE_HINT in system:
        return system.replace(NATIVE_HINT, fence)
    if "【画布工具协议】" in system:
        return system
    return f"{system}\n\n{fence}"

# 模型自己编的「围栏名」当函数名时的兜底：把它拆回 tool + args 两个字段。
_FENCE_NAMES = frozenset({"agent-tool", "agent_tool", "agenttool", "agent tool"})


class ProviderError(RuntimeError):
    """provider 侧失败：message 直接给前端看，所以必须写人话。"""


def _linked(agent: dict[str, Any]) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    """助手关联了「设置 → 模型接入」时，返回 (连接, 选中的模型)。

    只按 id 查，查不到就当没关联：老配置没有这两个字段，行为一字不变。
    这里只读配置、不发网络；明文 Key 由 `provider_store.key_of()` 在调用时
    从环境变量 / 密钥文件解引用，绝不落到 agent 配置里。
    """
    pid = str(agent.get("provider_ref") or "").strip()
    if not pid:
        return None, None
    provider = provider_store.provider_of(pid)
    if provider is None or provider.get("enabled") is False:
        return None, None
    mid = str(agent.get("model_ref") or "").strip()
    model = provider_store.model_of(mid) if mid else None
    if model and str(model.get("provider") or "") != str(provider.get("id") or ""):
        model = None                       # 模型不属于这条连接，别串台
    return provider, model


def _check_url(url: str) -> str:
    if not url:
        raise ProviderError("还没有填 API 地址")
    if not (url.startswith("http://") or url.startswith("https://")):
        raise ProviderError(f"API 地址要以 http:// 或 https:// 开头：{url}")
    return url


def base_url(agent: dict[str, Any]) -> str:
    provider, _ = _linked(agent)
    if provider is not None:
        url = str(provider.get("base") or "").strip().rstrip("/")
        if not url:
            raise ProviderError(
                f"关联的模型接入「{provider.get('label') or provider.get('id')}」还没填接口地址")
        return _check_url(url)
    return _check_url(str(agent.get("base_url") or "").strip().rstrip("/"))


def _key(agent: dict[str, Any]) -> str:
    provider, _ = _linked(agent)
    if provider is not None:
        key = provider_store.key_of(provider).strip()
        if key:
            return key
        raise ProviderError(
            f"关联的模型接入「{provider.get('label') or provider.get('id')}」还没有设置 Key"
            "（到 设置 → 模型接入 里填，Key 不回传前端）")
    key = str(agent.get("_key") or "").strip()
    if not key:
        raise ProviderError("还没有设置 API Key（在管理界面填，Key 只存服务端）")
    return key


def model_of(agent: dict[str, Any], wanted: str = "") -> str:
    provider, model = _linked(agent)
    if provider is not None and model is not None:
        full = str(model.get("id") or "")
        short = full.split("/", 1)[-1] if "/" in full else full
        # 前端（任务台 / 画布面板）记的「上次选的模型」也认，但必须确实属于这条
        # 连接：不能拿上一条连接的模型名，配这条连接的 Key 去请求。
        # 2026-11-23 之前这里任何 wanted 都返回 short——用户在下拉里换了模型却
        # 一直用同一个，界面上「选了没用」，什么报错都没有。
        want = str(wanted or "").strip()
        if want and want not in (short, full):
            for row in provider_store.models(str(provider.get("id") or "")):
                if row.get("enabled") is False:
                    continue
                rid = str(row.get("id") or "")
                rshort = rid.split("/", 1)[-1] if "/" in rid else rid
                if want in (rid, rshort):
                    return rshort
        return short
    models = [str(m) for m in (agent.get("models") or []) if str(m).strip()]
    # 手填接法（没关联模型接入连接）同样不能把别家的型号名发出去：前端记着上一家
    # 的模型名时直送本家地址，上游回「supported API model names are deepseek-*」，
    # 用户看到的就是「GLM 和 DeepSeek 打架」。认不出就退回本助手第一个模型。
    if wanted and (not models or wanted in models):
        return wanted
    if models:
        return models[0]
    raise ProviderError("这个助手还没填模型")


def models_of(agent: dict[str, Any]) -> list[str]:
    """这个助手当前能用的模型名（关联模型接入时从那条连接下解析）。

    `routes_prompt_ai` / `pipeline_runners` 挑模型时也要走同一份，否则助手
    关联好了、聊天能用，但提示词 AI 和文本流水线会报「还没填模型」——
    同一个配置在不同入口给出两种结论，最难排查。
    """
    provider, model = _linked(agent)
    if provider is not None:
        out: list[str] = []
        linked = ""
        if model is not None:
            full = str(model.get("id") or "")
            linked = full.split("/", 1)[-1] if "/" in full else full
        if linked:
            out.append(linked)
        # 关联的那一个排最前（老行为的 [0] 仍是它），后面按目录补齐同连接的
        # 其它对话模型：助手面板要能「换个模型接着说」，看图挑视觉模型也需要候选。
        # 只列「对话用途」的（见 provider_store.uses_of）——生图/生视频模型在这里
        # 一个都不出现，选了必然 400。
        for row in provider_store.models(str(provider.get("id") or "")):
            if "chat" not in provider_store.uses_of(row):
                continue
            full = str(row.get("id") or "")
            if row.get("enabled") is False:
                continue
            name = full.split("/", 1)[-1] if "/" in full else full
            if name and name not in out:
                out.append(name)
        return out
    return [str(m) for m in (agent.get("models") or []) if str(m).strip()]


def model_options(agent: dict[str, Any]) -> list[dict[str, Any]]:
    """助手面板的模型下拉：名字 + 显示名 + 能吃什么（模态标签）。

    `name` 必须与请求里发出去的一致（provider 前缀已剥掉），否则前端选了、
    后端认不出，又变成「选了没用、还没有任何报错」。
    """
    names = models_of(agent)
    provider, _ = _linked(agent)
    rows: dict[str, dict[str, Any]] = {}
    if provider is not None:
        for row in provider_store.models(str(provider.get("id") or "")):
            rid = str(row.get("id") or "")
            rows[rid.split("/", 1)[-1] if "/" in rid else rid] = row
    out: list[dict[str, Any]] = []
    for name in names:
        row = rows.get(name) or {}
        domains = domains_mod.of(row).get("domains") if row else []
        out.append({"name": name, "id": str(row.get("id") or name),
                    "label": str(row.get("label") or name),
                    "domains": list(domains or []),
                    "domains_label": [domains_mod.label_of(item) for item in (domains or [])],
                    "vision": "image" in (domains or [])})
    return out


def system_prompt(agent: dict[str, Any], context: str = "") -> str:
    role = str(agent.get("system_prompt") or "").strip() or agent_store.DEFAULT_SYSTEM_PROMPT
    if not context:
        return role
    return f"{role}\n\n【当前画布上下文】\n{context}"


MIN_DIALOG_ROOM = 1200          # 留给「用户这句话 + 模型正常作答」的余量
DOCS_MARK = "【附件正文】"


def _is_context_overflow(status: int, body: str) -> bool:
    """上游这次失败是不是「上下文超了」。

    只有认出来才收缩重发：把 401 / 403 甚至模型名写错也当成超限去重试，
    用户会连等好几次同样的失败，最后拿到的报错还被我们的重试说明盖住了。
    """
    if status not in (400, 413, 422):
        return False
    text = str(body or "").lower()
    return any(hint in text for hint in _OVERFLOW_HINTS)


def _fit_docs(text: str, room: int) -> str:
    """附件正文超出余量时裁中间、留头尾，并写清「中间还有多少字没读」。

    为什么留尾巴而不是「留开头、砍结尾」：正文块排在消息前面，用户亲手打的
    那句话紧跟在它后面。只留开头会把提问一起砍掉——答非所问比读不全更糟。
    所以头部保留正文、尾部（约 800 字）保留提问，中间用一句说明接上。

    裁在行边界上：半句话留在末尾会被模型当成完整的一句去理解。
    """
    body = str(text or "")
    if room <= 0 or len(body) <= room:
        return body
    at = body.find(DOCS_MARK)
    if at < 0:
        return body                # 没有附件正文可裁，交给 _messages 报错
    head, docs = body[:at], body[at:]
    # 尾部至少留 800 字给提问；提问特别长时按余量的四分之一给，别把正文全挤掉
    tail_keep = min(800, max(200, room // 4))
    if len(docs) <= tail_keep:
        return body
    tail = docs[-tail_keep:]
    keep = max(0, room - len(head) - len(tail) - 200)
    cut = docs[:keep]
    if "\n" in cut:
        cut = cut[:cut.rfind("\n")] or cut
    dropped = max(0, len(docs) - tail_keep - len(cut))
    return (f"{head}{cut}\n……（附件正文超出本轮上下文预算，中间还有 {dropped} 字没读。"
            f"要读完就把它拆成两部分分两次发，或到 设置 → 模型接入 "
            f"把这个模型的「上下文窗口」填成官方值。）\n"
            f"（下面是这条消息的末尾部分）\n{tail}")


def _messages(system: str, message: str, history: list[dict[str, Any]],
              budget: int = 0) -> list[dict[str, str]]:
    """拼 messages，并按预算裁掉过老的历史。

    为什么需要：长对话一定会撞模型的上下文上限。撞上时厂商回 400
    context_length_exceeded，前端只看到「请求失败」，用户会以为服务挂了，
    实际上是历史太长 —— 这个错误自己几乎无法从现象反推出来。

    裁剪规则三条，缺一条都会出更糟的错：
      1. **最新一条用户消息永不裁剪**。裁掉它等于没回答用户这次问的东西。
      2. **按完整轮次从最近往前吃**，且不留一条没有提问的 assistant 开头。
         半截对话的开头会让模型接着一个不存在的上文往下说。
      3. **system 自己就超预算时明确报错**，不发一个注定被拒的请求 ——
         让用户去改提示词，比让他看一句 context_length_exceeded 有用。

    被裁掉的轮次会在 system 末尾留一句说明：模型知道「前面还有内容」，
    比它以为对话才刚刚开始要安全得多。
    """
    text = str(message or "").strip()
    limit = int(budget or 0)
    head = system
    if limit > 0:
        if len(head) + len(text) >= limit:
            raise ProviderError(
                f"系统提示（{len(head)} 字）加上本次提问（{len(text)} 字）已经超出"
                f"上下文预算 {limit} 字。请缩短系统提示，或到 设置 → 模型接入 "
                f"核对这个模型的「上下文窗口」。")

    rows: list[tuple[str, str]] = []
    for item in history or []:
        role = str(item.get("role") or "").strip()
        content = str(item.get("content") or "").strip()
        if role in ("user", "assistant") and content:
            rows.append((role, content))

    kept: list[tuple[str, str]] = []
    dropped = 0
    if limit > 0:
        room = limit - len(head) - len(text)
        used = 0
        for role, content in reversed(rows):
            if used + len(content) > room:
                break
            kept.append((role, content))
            used += len(content)
        kept.reverse()
        # 裁完开头可能是一条 assistant（它的 user 被裁掉了）：丢掉它，
        # 否则模型会顺着一个没头没尾的回答继续编。
        while kept and kept[0][0] == "assistant":
            kept.pop(0)
        dropped = len(rows) - len(kept)
    else:
        kept = rows

    if dropped > 0:
        head = (f"{head}\n\n（说明：更早的 {dropped} 条消息因长度限制未随本次请求发送，"
                f"如果需要其中的细节，请让用户重新提供。）")

    out: list[dict[str, str]] = [{"role": "system", "content": head}]
    for role, content in kept:
        out.append({"role": role, "content": content})
    if text:
        out.append({"role": "user", "content": text})
    return out


def _audio_part(url: str) -> dict[str, Any] | None:
    """`data:audio/mp3;base64,xxx` → OpenAI 的 input_audio part。

    Chat Completions 收音频只有这一种写法（`input_audio` + base64 + 格式名），
    且只认 wav / mp3；别的格式不是「也许多数网关认」，而是必然 400。
    """
    text = str(url or "")
    if not text.startswith("data:audio/"):
        return None
    head, _, body = text.partition(",")
    fmt = head[len("data:audio/"):].split(";")[0].strip().lower()
    if fmt not in ("wav", "mp3") or not body:
        return None
    return {"type": "input_audio", "input_audio": {"data": body, "format": fmt}}


def _attach_media(messages: list[dict[str, Any]], images: list[str],
                  audios: list[str] | None = None) -> bool:
    """把本轮图片 / 音频塞进最后一条 user 消息，改成 OpenAI 的 content parts 形状。

    为什么改在 messages 里而不是另开字段：content parts 是 Chat Completions
    唯一的图文音混合写法，历史裁剪、工具回喂都复用同一份 messages，改这一处
    就等于两条链路同时生效。

    返回是否真的挂上了（messages 里没有 user 行时说明调用方把正文清空了，
    这时发附件只会让上游 400，干脆不发）。
    """
    parts_extra: list[dict[str, Any]] = [
        {"type": "image_url", "image_url": {"url": url}} for url in images]
    for url in (audios or []):
        part = _audio_part(url)
        if part:
            parts_extra.append(part)
    if not parts_extra:
        return False
    for row in reversed(messages):
        if row.get("role") != "user":
            continue
        content = row.get("content")
        if isinstance(content, list):
            return True
        parts: list[dict[str, Any]] = [{"type": "text", "text": str(content or "")}]
        parts.extend(parts_extra)
        row["content"] = parts
        return True
    return False


def _detach_media(messages: list[dict[str, Any]], note: str) -> None:
    """上游不认附件时退回纯文本：正文恢复成字符串，并把「这次看不到」写在前面。"""
    for row in reversed(messages):
        if row.get("role") != "user":
            continue
        content = row.get("content")
        if isinstance(content, list):
            text = "\n".join(str(part.get("text") or "") for part in content
                             if isinstance(part, dict) and part.get("type") == "text").strip()
            row["content"] = (note + ("\n\n" + text if text else "")).strip()
        return


def native_tools(agent: dict[str, Any], *, has_canvas: bool = True) -> list[dict[str, Any]]:
    """本次会话要下发的工具（agent 配了 native_tools=false 可整体关闭）。

    两条腿合在一张清单里（2026-11-23）：
      * **画布工具**（`agent_canvas_tools`）——执行在浏览器，服务端只转 step；
      * **服务端工具**（`agent_server_tools`）——任务中心 / 模型目录 / 生成提交。

    只下发服务端那 6 个正是「画布动不了」的根因：模型在提示词里找不到画布
    工具的入口，就自己编了个 `agent-tool`，然后每次都被白名单拒掉。
    非画布页（`has_canvas=False`）只下发不依赖画布 DOM 的工具（`NON_CANVAS_TOOLS`，
    含 `canvas.create` / `ui.ask` / `skill.files` / `skill.read` / `h3.lint`）与服务端工具，
    防止模型在 `/studio` 等页反复调 `canvas_stats` / `node_create` 连续报错。
    """
    if agent.get("native_tools") is False:
        return []
    write_allowed = bool((agent.get("capabilities") or {}).get("write"))
    # 体检只留一个入口：sys.check（画布工具、等前端执行）与 listening_status
    # （服务端、含队列/最近失败）功能重复，模型两个都发时本轮停在等前端、
    # 没有最终汇报（2026-12-25 GLM 实测两次）。原生工具清单里不再下发
    # sys.check；正文协议那条路前端实现保留，老会话照常能跑。
    canvas = [row for row in canvas_tools.available(agent)
              if row["function"]["name"] != "sys.check"
              and (has_canvas or row["function"]["name"] in NON_CANVAS_TOOLS)]
    return canvas + server_tools.available(write_allowed)


def _call_of(slot: dict[str, str]) -> tuple[str, dict[str, Any]]:
    """一条 tool_call → (归一后的工具名, 参数字典)。

    模型把围栏名 `agent-tool` 当函数名来调时（提示词里只有这个名字最像入口），
    真正的工具与参数被塞在 `{tool, args}` 里。这里拆开，别让一个好动作
    因为包了一层壳就被判成「工具不存在」。
    """
    try:
        args = json.loads(slot.get("args") or "{}")
    except ValueError:
        args = {}
    if not isinstance(args, dict):
        args = {}
    name = str(slot.get("name") or "").strip()
    if name.lower() in _FENCE_NAMES:
        inner = str(args.get("tool") or args.get("name") or "").strip()
        inner_args = args.get("args")
        if inner:
            return proto.normalize_tool_name(inner), inner_args if isinstance(inner_args, dict) else {}
    return proto.normalize_tool_name(name), args


def _cut_note(max_tokens: int) -> str:
    """输出被 max_tokens 截断时补的一句话。

    为什么必须说出来：流是 200 的，字也确实出来了，只是**没写完**。界面上看起来
    像一次正常回答，实际后半个镜头的提示词根本没写——用户要到出片跑偏才发现。
    """
    cap = (f"助手配置里的「单次输出上限」是 {max_tokens} token"
           if max_tokens > 0 else "用的是模型默认输出上限")
    return (f"\n\n（这一轮被输出上限截断了：{cap}。一口气写好几条长提示词会不够用——"
            "把任务拆小（一次一到两个节点），或在 设置 → AI 助手 把「单次输出上限」"
            "调大 / 留空跟随模型。）")


def _denied(name: str, args: dict[str, Any]) -> dict[str, Any]:
    """模型调了一个没下发的工具：分「没这个工具」与「权限没开」两种说法。

    以前一律回「工具未开放给这个助手」，用户和模型都读不出到底是名字写错了
    还是能力位没开，只能原地重试同一个错误。
    """
    if name in agent_store.TOOL_GROUPS:
        return {"ok": False, "data": None,
                "summary": f"这个助手没开「{proto.LABELS.get(name, name)}」这类操作的权限"}
    if "agent-tool" in str(name).lower().replace("_", "-"):
        return {"ok": False, "data": None,
                "summary": "不要调用 agent-tool：直接调用函数清单里的具体工具（如 node_get / prompt_set）"}
    return {"ok": False, "data": None,
            "summary": f"没有 {name} 这个工具：名字只能取工具清单里的，不要自己发明"}


def _accumulate_tool_calls(delta: dict[str, Any], calls: dict[int, dict[str, str]]) -> None:
    """把流式增量里的 tool_calls 片段拼回去：arguments 是按字符分片的，必须累积。"""
    for piece in delta.get("tool_calls") or []:
        if not isinstance(piece, dict):
            continue
        try:
            index = int(piece.get("index") or 0)
        except (TypeError, ValueError):
            index = 0
        slot = calls.setdefault(index, {"id": "", "name": "", "args": ""})
        if piece.get("id"):
            slot["id"] = str(piece["id"])
        fn = piece.get("function") or {}
        if fn.get("name"):
            slot["name"] += str(fn["name"])
        if fn.get("arguments"):
            slot["args"] += str(fn["arguments"])


def _headers(agent: dict[str, Any]) -> dict[str, str]:
    provider, _ = _linked(agent)
    headers: dict[str, str] = {}
    if provider is not None:
        # 「模型接入」里填的自定义头（如自建网关的 X-Client）也一并带上。
        for name, value in (provider.get("headers") or {}).items():
            headers[str(name)] = str(value)
        auth = provider.get("auth") or {}
        mode = str(auth.get("mode") or "header").strip().lower()
        if mode == "header":
            prefix = auth.get("prefix")
            headers[str(auth.get("header") or "Authorization")] = (
                (str(prefix) if prefix is not None else "Bearer ") + _key(agent))
        # mode=query 时 Key 走 URL（见 _endpoint），这里不重复塞进头里。
    else:
        headers["Authorization"] = f"Bearer {_key(agent)}"
    headers["Content-Type"] = "application/json"
    headers["Accept"] = "text/event-stream"
    return headers


def _tool_events(name: str, args: dict, ok: bool, summary: str) -> list[str]:
    """服务端工具的卡片事件：step（宣告）+ step_done（已执行完，结果在内）。

    前端对 step_done 直接画成已完成卡片（status='server'），不会把它排进
    浏览器的待执行队列——否则会在前端再跑一遍这些工具（前端根本没有实现）。
    """
    label = proto.LABELS.get(name, name)
    card = {"tool": name, "label": label, "brief": summary, "args": args}
    return [proto.embed_event({"type": "step", **card}),
            proto.embed_event({"type": "step_done", **card,
                               "ok": ok, "note": summary})]


def _approval_events(pending: Any, name: str, args: dict, decision: str) -> list[str]:
    """审批请求 + 决策结果的卡片事件（embed_event 信封透传，前端无需改 SSE）。"""
    label = proto.LABELS.get(name, name)
    info = approval.pending_info(pending)
    card = {"tool": name, "label": label, "brief": str(args or "")[:160], "args": args,
            "requestId": info["requestId"]}
    out = [proto.embed_event({"type": "approval_request", **card})]
    out.append(proto.embed_event({"type": "approval_resolved", **card,
                                  "decision": decision}))
    return out


async def _gate_write(name: str, args: dict, agent_id: str,
                      permission: Optional[dict[str, Any]]):
    """写工具执行前的审批门（异步生成器）。

    一般写工具只有前端显式声明 ``permission.mode == 'request'`` 时才拦；
    老前端 / e2e 不传该参数 → 直接放行（向后兼容）。
    例外（2026-12-25 用户口径）：删除类工具（task_cancel）**任意模式都拦**，
    且不吃 `acceptForSession` 白名单——删除每次都要当场授权。画布侧的
    node.delete / 大批量修改由前端同一口径拦截（canvas-agent / global-agent）。
    `acceptForSession` 记入进程内白名单，同会话同名工具后续免确认。

    **必须做成生成器**：`approval_request` 要在挂起**之前**就 yield 给前端，
    否则前端收不到审批卡、用户无法决策、整条流死锁到超时（实测踩过）。
    yield 出 `(是否放行, 事件帧)` 元组：先发请求帧 → 挂起等决策 → 再发结果帧。
    """
    mode = str((permission or {}).get("mode") or "").strip().lower()
    delete_like = name in approval.DELETE_LIKE_TOOLS
    if mode != "request" and not delete_like:
        yield True, None
        return
    if not server_tools.is_write(name):
        yield True, None                     # 读工具从不拦
        return
    if not delete_like and approval.is_granted(agent_id, name):
        yield True, None                     # 本会话已授权（删除类不吃白名单）
        return

    pending = approval.new_request(agent_id, name)
    approval.bind_event(pending)
    # 先把「等待审批」卡片推给前端，再挂起等三按钮决策——两件事分开发。
    announce = proto.embed_event({"type": "approval_request", "tool": name,
                                  "label": proto.LABELS.get(name, name),
                                  "brief": str(args or "")[:160], "args": args,
                                  "risk": "delete" if delete_like else "",
                                  "requestId": pending.request_id})
    yield False, announce                    # 请求帧先落地，前端立刻能弹卡
    decision = await approval.wait_decision(pending)
    resolved = proto.embed_event({"type": "approval_resolved", "tool": name,
                                  "label": proto.LABELS.get(name, name),
                                  "requestId": pending.request_id, "decision": decision})
    allowed = decision in (approval.DECISION_ACCEPT, approval.DECISION_ACCEPT_SESSION)
    yield allowed, resolved                  # 结果帧在决策后发出


def _endpoint(agent: dict[str, Any]) -> str:
    url = base_url(agent) + "/chat/completions"
    provider, _ = _linked(agent)
    if provider is not None:
        auth = provider.get("auth") or {}
        if str(auth.get("mode") or "").strip().lower() == "query":
            sep = "&" if "?" in url else "?"
            url += sep + urlencode({str(auth.get("query") or "api_key"): _key(agent)})
    return url


def _client_kwargs(url: str) -> dict:
    """回环地址一律绕代理。

    环境里有 http_proxy 时（国内网络常见），httpx 默认 trust_env=True 会把
    `127.0.0.1:11434` 这种本地 Ollama / 本地 CLI daemon 的请求也送去代理，
    实测表现为「连得上但永远收不到数据」，最后 120s 超时。外网地址仍按环境走，
    该代理的照代理。
    """
    # 代理显式解析（proxy_env）：trust_env=True 解析 NO_PROXY 的 [::1] 会崩
    return proxy_env.httpx_kwargs(url)


def _is_ipv6_literal(host: str) -> bool:
    name = str(host or "").strip().strip("[]")
    if not name:
        return False
    try:
        return isinstance(ipaddress.ip_address(name), ipaddress.IPv6Address)
    except ValueError:
        return False


def _async_client(url: str, timeout: httpx.Timeout) -> httpx.AsyncClient:
    """构造异步客户端：Windows 下优先走 IPv4，避开 anyio 撞 IPv6 黑洞导致的 10s ConnectTimeout。

    测试替换 `httpx.AsyncClient` 时自动走原分支，不影响 MockTransport 注入。
    """
    kw = _client_kwargs(url)
    if httpx.AsyncClient is _ORIG_ASYNC_CLIENT:
        host = ""
        try:
            host = urlparse(url).hostname or ""
        except ValueError:
            host = ""
        proxy = proxy_env.proxy_for(url)
        use_v6 = _is_ipv6_literal(host) or bool(proxy and _is_ipv6_literal(proxy.hostname or ""))
        if not use_v6:
            tr = httpx.AsyncHTTPTransport(
                local_address="0.0.0.0",
                proxy=urlunsplit(proxy) if proxy else None,
            )
            return httpx.AsyncClient(timeout=timeout, transport=tr, trust_env=False)
    return httpx.AsyncClient(timeout=timeout, **kw)


async def chat_stream(agent: dict[str, Any], message: str,
                      history: list[dict[str, Any]] | None = None,
                      model: str = "", context: str = "",
                      permission: dict[str, Any] | None = None,
                      images: list[str] | None = None,
                      audios: list[str] | None = None,
                      canvas_id: str | None = None) -> AsyncIterator[str]:
    """逐段产出正文增量（支持原生 function calling、图片/音频附件与自动降级）。"""
    plan = agent_context.budget(agent, model or str(agent.get("model_ref") or ""),
                                sample=message)
    limit = int(plan["chars"])
    has_canvas = True if canvas_id is None else bool(
        str(canvas_id).strip() and str(canvas_id).strip() != "__global__")
    tools = native_tools(agent, has_canvas=has_canvas)
    write_allowed = bool((agent.get("capabilities") or {}).get("write"))
    allowed = {row["function"]["name"] for row in tools}
    system = system_prompt(agent, context)
    if tools and "【画布工具】" not in system and "【画布工具协议】" not in system:
        system = f"{system}\n\n{NATIVE_HINT}"
    if tools and not has_canvas and "【当前页面状态】" not in system:
        system = f"{system}\n\n{NO_CANVAS_HINT}"
    pending_images = [str(url) for url in (images or []) if str(url or "").strip()]
    pending_audios = [str(url) for url in (audios or []) if str(url or "").strip()]

    def _build(room_chars: int) -> list[dict[str, Any]]:
        """按给定预算拼一次 messages（收缩重发时整份重拼，不残留上轮的裁剪痕迹）。"""
        text = _fit_docs(message, room_chars - len(system) - MIN_DIALOG_ROOM)
        rows = _messages(system, text, history, room_chars)
        if (pending_images or pending_audios) and not _attach_media(
                rows, pending_images, pending_audios):
            pending_images.clear()
            pending_audios.clear()
        return rows

    timeout = httpx.Timeout(CONNECT_TIMEOUT, read=READ_TIMEOUT)
    endpoint = _endpoint(agent)
    shrunk = 0
    thinking_mode = str(agent.get("thinking") or "").strip().lower()
    thinking_unsupported = False
    think_retried = False
    async with _async_client(endpoint, timeout) as client:
        while True:
            messages = _build(limit)
            retry = False
            round_no = 0
            while round_no <= MAX_TOOL_ROUNDS:
                payload: dict[str, Any] = {
                    "model": model_of(agent, model),
                    "messages": messages,
                    "stream": True,
                }
                temp = temperature_of(agent)
                if temp is not None:
                    payload["temperature"] = temp
                max_tokens = int(agent.get("max_tokens") or 0)
                if max_tokens > 0:
                    payload["max_tokens"] = max_tokens
                if thinking_mode == "off" and not thinking_unsupported:
                    payload["thinking"] = {"type": "disabled"}
                # 最后一轮不再带 tools：强制模型给文字结论，避免无限续工具。
                if tools and round_no < MAX_TOOL_ROUNDS:
                    payload["tools"] = _wire_tools(tools)

                text = ""
                think_chars = 0
                calls: dict[int, dict[str, str]] = {}
                degraded = False
                stop_reason = ""
                try:
                    async with client.stream("POST", endpoint, json=payload,
                                             headers=_headers(agent)) as response:
                        if response.status_code >= 400:
                            body = (await response.aread()).decode("utf-8", "ignore")[:4000]
                            if (pending_images or pending_audios) and \
                                    response.status_code in (400, 413, 415, 422):
                                # 附件这一腿断了：摘掉附件、退回纯文本重发，并把原因
                                # 直接写进正文。换模型（如 deepseek-flash）就能真看图。
                                what = "图片" if pending_images and not pending_audios else (
                                    "音频" if pending_audios and not pending_images else "图片和音频")
                                note = (f"（这个模型（{payload['model']}）没能接收{what}，"
                                        f"这一轮只看得到附件清单。换成支持视觉的模型"
                                        f"（例如 deepseek-flash）就能直接看图。）\n\n")
                                pending_images.clear()
                                pending_audios.clear()
                                _detach_media(messages, note.rstrip())
                                yield proto.embed_event({"type": "text", "delta": note})
                                continue
                            if _is_context_overflow(response.status_code, body) \
                                    and shrunk < MAX_SHRINK:
                                # 估的窗口比真实窗口大（或者工具协议 / 图表挤爆了）：
                                # 直接失败等于让用户自己猜「该少传点什么」。缩一半重拼
                                # 再发一次，并把这件事写在正文里——静默重试会让用户
                                # 以为「本来就能读」，下次又白等一轮。
                                limit = max(MIN_ATTEMPT_CHARS, limit // 2)
                                shrunk += 1
                                retry = True
                                note = (f"（上游报上下文超限，本轮已把预算收缩到约 "
                                        f"{limit} 字重发。要一次读完，请到 设置 → 模型接入 "
                                        f"核对这个模型的「上下文窗口」。）\n\n")
                                yield proto.embed_event({"type": "text", "delta": note})
                                break
                            if "thinking" in payload and response.status_code in (400, 422):
                                # 并非所有 OpenAI 兼容网关都认 `thinking` 字段：
                                # 被拒时自动摘掉重发，不拖垮正常请求。
                                thinking_unsupported = True
                                retry = True
                                break
                            if "tools" in payload and _tools_rejected(
                                    response.status_code, body):
                                # 上游不认 tools 参数（400/404/422，不限轮次；
                                # 温度/上下文/max_tokens 类错误已在
                                # _tools_rejected 里排除、走下面的原样报错）：
                                # 剥掉 tools 退回文本围栏协议，并把系统提示里的
                                # native 说明整段换成围栏版（_fence_system）。
                                # messages 只换首行 system，工具轮已积累的
                                # tool 结果不能丢。notice 在流外发（见下）。
                                tools = []
                                degraded = True
                                system = _fence_system(system)
                                if messages and messages[0].get("role") == "system":
                                    messages[0] = {**messages[0], "content":
                                                   _fence_system(str(messages[0].get("content") or ""))}
                            else:
                                raise ProviderError(_http_error(response.status_code, body))
                        async for line in response.aiter_lines():
                            line = str(line or "").strip()
                            if not line or not line.startswith("data:"):
                                continue
                            raw = line[5:].strip()
                            if not raw or raw == "[DONE]":
                                continue
                            try:
                                obj = json.loads(raw)
                            except ValueError:
                                continue
                            if isinstance(obj.get("error"), dict):
                                raise ProviderError(
                                    str(obj["error"].get("message") or obj["error"])[:300])
                            choices = obj.get("choices") or []
                            if not choices:
                                continue
                            delta = (choices[0] or {}).get("delta") or {}
                            chunk = delta.get("content")
                            if isinstance(chunk, str) and chunk:
                                text += chunk
                                yield chunk
                            # 推理模型的思考增量（DeepSeek R1 / Qwen 等走
                            # reasoning_content，部分网关叫 reasoning）。既不能拼进正文
                            # —— 拼进去会被写回历史、下一轮又发给模型；也不能丢 ——
                            # 丢掉就是几十秒空白，用户以为助手卡死。单独成一条 thinking
                            # 事件，前端折成可展开的「思考过程」；老前端不认识这个 type，
                            # 本来就跳过（agent_protocol 的信封是原样透传）。
                            think = delta.get("reasoning_content") or delta.get("reasoning")
                            if isinstance(think, str) and think:
                                think_chars += len(think)
                                yield proto.embed_event({"type": "thinking", "delta": think})
                            reason = (choices[0] or {}).get("finish_reason")
                            if reason:
                                stop_reason = str(reason)
                            _accumulate_tool_calls(delta, calls)
                except httpx.TimeoutException:
                    raise ProviderError("上游超时（120s 没收到任何内容），换个模型或稍后重试") from None
                except httpx.ConnectError as exc:
                    raise ProviderError(f"连不上 API 地址：{exc}") from None
                except httpx.HTTPError as exc:
                    raise ProviderError(f"请求失败：{type(exc).__name__}") from None
                except ProviderError:
                    raise

                if degraded:
                    # 降级必须可见：notice 事件由前端展示，不静默变弱。
                    yield proto.embed_event({"type": "notice",
                                             "text": TOOLS_DEGRADED_NOTICE})
                    continue
                if retry:
                    continue

                if not calls:
                    if not text.strip():
                        if think_chars > 0 and not think_retried:
                            # 推理模型把输出额度全烧在思考里时，自动补救一次：
                            # 尝试关闭思考 + 提醒直出正文，避免让用户白等报错。
                            think_retried = True
                            thinking_mode = "off"
                            messages = list(messages) + [{
                                "role": "user",
                                "content": "请跳过冗长思考过程，直接简明输出最终结构化正文结果。",
                            }]
                            continue
                        if think_chars > 0:
                            raise ProviderError(
                                f"模型把输出额度全花在思考过程（{think_chars} 字）里，正文为空"
                                f"（finish_reason={stop_reason or 'unknown'}）；"
                                f"请在「设置 → AI 助手」调大单次输出上限或改用直出模型")
                        raise ProviderError("上游返回了空回复（可能是模型不支持流式或上下文过长）")
                    if stop_reason == "length":
                        yield proto.embed_event({"type": "text", "delta": _cut_note(max_tokens)})
                    return

                # 输出到顶了：这时的 tool_call 很可能是**写到一半**的（参数 JSON 不完整，
                # 解析出来是 {} 或半截字符串）。照旧执行等于把半句提示词写进节点，
                # 节点上有字、用户看不出缺了什么——比报错更糟。先明说，再让人拆小重来。
                if stop_reason == "length":
                    yield proto.embed_event({"type": "text", "delta": _cut_note(max_tokens)})
                    return

                # ---- 工具轮：执行 → 卡片事件 → 结果回喂，进入下一轮 ----
                ordered = [calls[key] for key in sorted(calls)]
                messages.append({"role": "assistant", "content": text or None, "tool_calls": [
                    {"id": slot["id"] or f"call_{i}", "type": "function",
                     "function": {"name": slot["name"].strip(), "arguments": slot["args"] or "{}"}}
                    for i, slot in enumerate(ordered)]})
                outcome: dict[str, bool] = {"continue": False}
                async for frame in openai_http_tools.run_tool_round(
                    ordered, messages, allowed=allowed,
                    agent_id=str(agent.get("id") or ""), write_allowed=write_allowed,
                    permission=permission, call_of=_call_of, tool_events=_tool_events,
                    gate_write=_gate_write, denied=_denied, outcome=outcome,
                ):
                    yield frame
                if not outcome["continue"]:
                    return
                round_no += 1
            if not retry:
                return


async def _probe_once(client: httpx.AsyncClient, endpoint: str,
                      headers: dict[str, str], payload: dict[str, Any]) -> dict[str, Any]:
    """发一次与聊天同形状的流式请求，读到首个非空 content delta 才算过。

    返回 {status, content, body, sse}：sse=False 表示 200 但不是 SSE
    （HTML 首页 / 非流式 JSON 都算——聊天走流式，这类上游聊不了）。
    """
    async with client.stream("POST", endpoint, json=payload, headers=headers) as response:
        if response.status_code >= 400:
            body = (await response.aread()).decode("utf-8", "ignore")[:4000]
            return {"status": response.status_code, "content": "", "body": body, "sse": False}
        content = ""
        saw_data = False
        saw_reasoning = False
        async for line in response.aiter_lines():
            line = str(line or "").strip()
            if not line.startswith("data:"):
                continue
            raw = line[5:].strip()
            if not raw or raw == "[DONE]":
                continue
            saw_data = True
            try:
                obj = json.loads(raw)
            except ValueError:
                continue
            if isinstance(obj.get("error"), dict):
                return {"status": response.status_code, "content": "",
                        "body": str(obj["error"].get("message") or obj["error"])[:400],
                        "sse": True, "stream_error": True}
            choices = obj.get("choices") or []
            delta = (choices[0] or {}).get("delta") or {} if choices else {}
            if delta.get("reasoning_content") or delta.get("reasoning"):
                saw_reasoning = True
            chunk = delta.get("content")
            if isinstance(chunk, str) and chunk:
                content += chunk
                if content.strip():
                    break          # 首字到了就够了，不必等整段说完
        return {"status": response.status_code, "content": content, "body": "",
                "sse": saw_data, "saw_reasoning": saw_reasoning}


async def probe(agent: dict[str, Any], model: str = "") -> dict[str, Any]:
    """「测试连接」：与聊天同形状分段验证——连通 / 流式首字 / tools 接受度。

    以前是非流式、无 tools、无温度、空回复也算过，测绿了聊天照样红。
    现在发 stream:true + 配置温度（未设/None 不发，0 发 0）+ 一个 dummy
    tool，读到首个非空 content delta 才算流式过；空回复、HTML、非流式
    JSON 一律判失败并在 stages/reason 里说清哪段挂。

    tools 被拒（400/404/422 且非温度/上下文类）不算整体失败：去掉 tools
    重测，流式过了就 ok=True 并带 warning——聊天会降级为文本协议，
    用户有权在测试时就知道，而不是聊到一半才发现变弱。
    """
    started = time.time()
    stages: dict[str, Any] = {"connect": False, "stream": False, "tools": None}
    try:
        payload: dict[str, Any] = {
            "model": model_of(agent, model),
            "messages": [{"role": "user", "content": "请只回复两个字：正常"}],
            "stream": True,
        }
        temp = temperature_of(agent, default=None)
        if temp is not None:
            payload["temperature"] = temp
        configured = int(agent.get("max_tokens") or 0)
        # 推理模型思考也要吃 token，64 在 glm-5.3-flash 上偶发把预算全花在 reasoning_content
        # 导致正文为空；放宽到 256，普通模型在首个正文增量就立刻 break 并不多花 token。
        payload["max_tokens"] = min(configured, 256) if configured > 0 else 256
        _key(agent)
        endpoint = _endpoint(agent)
        headers = _headers(agent)
    except ProviderError as exc:
        # 「测试连接」本来就是要查出没填 key / 地址不对，这类错误必须结构化返回，
        # 不能抛——否则前端拿到 500 正文，弹出来的是一串 ASGI 堆栈。
        return {"ok": False, "reason": str(exc), "stages": stages}
    want_tools = agent.get("native_tools") is not False
    if want_tools:
        payload["tools"] = [{"type": "function", "function": {
            "name": "probe_ping", "description": "连通性测试占位工具，不要调用",
            "parameters": {"type": "object", "properties": {}}}}]
    timeout = httpx.Timeout(CONNECT_TIMEOUT, read=30.0)
    warning = ""
    try:
        async with _async_client(endpoint, timeout) as client:
            result = await _probe_once(client, endpoint, headers, payload)
            stages["connect"] = True
            if want_tools and _tools_rejected(result["status"], result["body"]):
                stages["tools"] = False
                retry = {k: v for k, v in payload.items() if k != "tools"}
                result = await _probe_once(client, endpoint, headers, retry)
                if result["status"] < 400 and result["content"].strip():
                    warning = ("上游不接受 tools（函数调用）：连接与流式正常，"
                               "但聊天将降级为文本协议，工具调用能力受限")
            elif want_tools and result["status"] < 400:
                stages["tools"] = True
    except httpx.TimeoutException:
        return {"ok": False, "reason": "连接超时（30s）", "stages": stages}
    except httpx.ConnectError as exc:
        return {"ok": False, "reason": f"连不上地址：{exc}", "stages": stages}
    except httpx.HTTPError as exc:
        return {"ok": False, "reason": f"请求失败：{type(exc).__name__}", "stages": stages}

    latency = int((time.time() - started) * 1000)
    if result["status"] >= 400:
        reason = _http_error(result["status"], result["body"])
        if stages["tools"] is False:
            reason += "（带 tools 与不带 tools 都被拒）"
        return {"ok": False, "reason": reason, "latency_": latency, "stages": stages}
    if result.get("stream_error"):
        return {"ok": False, "reason": f"流式响应里报错：{result['body']}",
                "latency_": latency, "stages": stages}
    if not result["sse"]:
        return {"ok": False,
                "reason": "上游返回的不是流式响应（可能是 HTML 页面或非流式 JSON），"
                          "聊天需要 SSE 流式——检查 API 地址是否填到 /v1 为止",
                "latency_": latency, "stages": stages}
    if not result["content"].strip():
        reason = ("上游推理模型在思考阶段耗尽了测试 token 上限，返回了空回复（没有正文增量）"
                  if result.get("saw_reasoning")
                  else "上游流式返回了空回复（没有正文增量），聊天会无话可说")
        return {"ok": False, "reason": reason, "latency_": latency, "stages": stages}
    stages["stream"] = True
    out: dict[str, Any] = {"ok": True, "latency_": latency, "model": payload["model"],
                           "preview": result["content"].strip()[:40], "stages": stages}
    if warning:
        out["warning"] = warning
        out["degraded"] = True
    return out

def _http_error(status: int, body: str) -> str:
    tips = {
        401: "（401：API Key 不对或已失效）",
        403: "（403：Key 没有这个模型的权限）",
        404: "（404：地址或模型名不对，注意地址要填到 /v1 为止）",
        429: "（429：触发限流或余额不足）",
    }
    detail = ""
    try:
        obj = json.loads(body)
        detail = str((obj.get("error") or {}).get("message") or "")[:200]
    except ValueError:
        detail = body[:120].replace("\n", " ")
    return f"{status} {tips.get(status, '')}{detail}"
