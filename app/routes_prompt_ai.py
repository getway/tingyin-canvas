# -*- coding: utf-8 -*-
"""节点提示词框的 AI 联动：扩写 / H3 适配 / 翻译 / 润色。

画布基线 `h3-canvas.js` 已经把按钮和调用协议写好了（`/api/prompt-tasks`），
但这个精简版以前只有 501 占位。这里把同一条契约接到 `agent_store` 里已经
配好的 AI 助手上——凡是能聊天的大模型都能用来改提示词，不需要再配一份。

为什么单独一个模块而不是塞进 routes_agent：
  - 提示词任务是一次性 text-in/text-out，不吃权限审批/画布工具，也不落会话；
  - 输出要按任务做硬校验（H3 六段式不能少段、占位符不能丢），是独立契约；
  - 画布脚本要的 provider 形状与 AI 助手列表不同，适配只在这一层做。
"""
from __future__ import annotations

import asyncio
import re
from typing import Any

from fastapi import APIRouter, Body, HTTPException

from . import agent_providers as providers
from . import (agent_store, agent_vision, ext, film_lab, prompt_ai_templates,
               prompt_materials, prompt_refs, prompt_skills)
from .agent_protocol import plain_text

router = APIRouter(tags=["prompt-ai"])

TASKS = {"expand", "adapt", "translate", "polish"}
EXTRA_MAX = 2000  # 用户额外说明上限，防止挤掉正文与素材清单
SECTIONS = ['subject_definitions', 'summary', 'retention_analysis',
            'detailed_description', 'overall_soundscape', 'non_diegetic_music']

# 上游不认图时 openai_http 会把一句说明写进正文（"这个模型没能接收图片…"）；
# 那是给人看的，不是提示词的一部分，必须剥掉，否则会被当成正文写进提示词框。
DEGRADE_RX = re.compile(
    r"(?m)^[（(][^\n]{0,220}?(?:这个模型|当前模型|看不到图|没能接收图片)[^\n]{0,220}[)）]\s*$")

# 素材忠实原则：只在这次真的带了素材时追加。纯文字扩写没有图可依，
# 加上它反而会逼模型写「无法确认」。
FAITH_RULES = (
    "【参考素材忠实原则（人物外观以附图为准；场景以用户约束为准）】\n"
    "1. 人物的长相、发型、发色、妆容、服装、体型、配饰一律以附图为准："
    "subject_definitions 里对人物只写「完全按 <Picture N>」这类锁定句，"
    "不要自己描写五官与穿搭。多视图 / 四视图里的同一人物视为同一个主体，不要写成多个人。\n"
    "2. 只有附图本身是实景 / 实拍画面时，场景、光线、天气、时间、道具才按图里能核实的写；"
    "看不出就留空，不许补写。\n"
    "3. 如果附图是角色设定图、四视图、三视图、立绘或纯色 / 灰色背景的人物展示图，"
    "它的背景只是展示底板，不是真实场景：不要据此写「灰色无缝背景」「摄影棚」「棚拍」"
    "等环境。此时场景、光线、天气、时间一律按用户的文字描述与「用户额外说明」写——"
    "用户说街上就写街上，不得改成参考图底板的颜色或场所。\n"
    "4. 用户额外说明里的场景 / 时间 / 地点约束优先于附图背景；"
    "只有人物外貌与附图冲突时才以附图为准。\n"
    "5. 素材有几份就写几份：清单里的 P1..Pn 都要在提示词里出现并被用到；"
    "A1..An 用于口型与音轨，不要凭空添加未接入的素材编号。\n"
    "6. 只补镜头语言（机位、运动、景别、节奏），不新增人物、地点、道具与剧情；"
    "用户额外说明里明确给出的主体（例如怀里的小猫）不算新增。")


def _models_of(agent: dict[str, Any]) -> list[str]:
    models = providers.openai_http.models_of(agent)
    if models:
        return models
    opts = [str(item.get("name") or "").strip() for item in providers.model_options(agent)
            if isinstance(item, dict) and str(item.get("name") or "").strip()]
    if opts:
        return opts
    if providers.kind_of(agent).startswith("ext:"):
        return ["web"]
    return []


@router.get("/api/prompt-models")
def list_prompt_models():
    """提示词框可用大模型清单：AI 助手已配模型 + 扩展提供的仅限提示词 Web 端模型。"""
    out: list[dict[str, Any]] = []
    for row in agent_store.list_agents():
        if row.get("enabled") is False or not providers.supports(row):
            continue
        aid = str(row.get("id") or "")
        name = str(row.get("name") or aid)
        prompt_only = providers.is_prompt_only(row)
        for m in _models_of(row)[:3]:
            suffix = "（仅提示词）" if prompt_only else ""
            out.append({
                "provider": aid,
                "model": m,
                "label": f"{name} · {m}{suffix}",
                "prompt_only": prompt_only,
            })
    for item in ext.registry.prompt_models():
        out.append({
            "provider": str(item.get("provider") or ""),
            "model": str(item.get("model") or "web"),
            "label": str(item.get("label") or item.get("provider") or ""),
            "prompt_only": True,
            "site": str(item.get("site") or ""),
            "ready": bool(item.get("ready", True)),
        })
    return {"models": out[:20]}


def _pick(provider: str, model: str) -> tuple[dict[str, Any], str]:
    """按 provider + model 选提示词模型：先认扩展仅限提示词模型，再走 AI 助手。"""
    aid = str(provider or "").strip()
    if aid:
        ext_hit = ext.registry.resolve_prompt_model(aid, model)
        if ext_hit is not None:
            return ext_hit
    agent = agent_store.get_agent(aid, raw=True) if aid else None
    if agent is not None and not providers.supports(agent):
        agent = None
    if agent is None or agent.get("enabled") is False:
        rows = [r for r in agent_store.list_agents() if providers.supports(r)]
        if not rows:
            ext_hit = ext.registry.resolve_prompt_model("", model)
            if ext_hit is not None:
                return ext_hit
            raise HTTPException(
                status_code=400,
                detail="还没有配置 AI 大模型（在 AI 助手里配 Key，或在内置浏览器登录提示词 Web 端）")
        if model:
            hit = next((r for r in rows if model in _models_of(r)), None)
            if hit:
                agent = agent_store.get_agent(str(hit.get("id") or ""), raw=True)
        if agent is None or agent.get("enabled") is False:
            agent = agent_store.get_agent(str(rows[0].get("id") or ""), raw=True)
    models = _models_of(agent)
    if not models:
        raise HTTPException(status_code=400, detail="这个助手还没填模型，无法改写提示词")
    wanted = str(model or "").strip()
    return agent, wanted if wanted in models else models[0]


def _model_info(raw: Any) -> dict[str, str]:
    """规整前端传来的当前节点生成模型信息（如 豆包 · Seedance 2.0 Fast / H3 / Qwen）。"""
    if isinstance(raw, dict):
        mid = str(raw.get("id") or "").strip()
        label = str(raw.get("label") or "").strip()
        kind = str(raw.get("kind") or "").strip().lower()
    else:
        mid = str(raw or "").strip()
        label, kind = "", ""
    return {"id": mid[:120], "label": (label or mid)[:120], "kind": kind[:40]}


def _model_line(target: str, gen_model: dict[str, str] | None) -> str:
    info = gen_model or {}
    name = info.get("label") or info.get("id") or ""
    if not name:
        return ""
    if target == "h3":
        return f"\n当前目标生成模型：{name}（H3 六段式视频引擎）。"
    if target == "video":
        return (f"\n当前目标生成模型：{name}（通用视频生成模型，不是 H3 引擎）。"
                "请按该视频模型偏好的自然连贯镜头语言写作，禁止强套 H3 六段式英文字段名"
                "（如 subject_definitions / retention_analysis / non_diegetic_music）。")
    if target == "audio":
        return (f"\n当前目标生成模型：{name}（音色生成模型，输出的是「这个声音念这段台词」）。")
    return f"\n当前目标生成模型：{name}（图片生成模型，静态单帧画面）。"


def _system(task: str, target: str, source: str, lang: str,
            facts: prompt_materials.Facts | None = None,
            skill: dict[str, Any] | None = None,
            fields=None,
            gen_model: dict[str, str] | None = None) -> str:
    # head 里的「保留哪些事实」跟着载体走：图片没有台词与音轨，把「台词」写进图片
    # 提示词的约束里，模型就会顺手补一句对白——那是视频口径串味的第一处。
    is_video = target in ("h3", "video")
    keeps = ("服装、镜头、台词等事实" if is_video
             else ("音色听感事实（性别年龄/音高/质感/语速/情绪）" if target == "audio"
                   else "服装、构图、光线、画风等事实"))
    head = ("你是听音画布的提示词编辑助手。只输出改写后的提示词本身，"
            "不要前言、解释、代码块或对话寒暄。"
            "保留原文里的人名、实体、" + keeps + "，不凭空换主体。"
            "用户若给了「额外说明」，它优先于原文与以下所有默认规则；"
            "冲突时按额外说明执行，但额外说明不能要求你输出解释或代码块。"
            + _model_line(target, gen_model))
    common = ("原文里的参考素材标记必须原样保留、编号不要改，两种写法都算标记："
              "尖括号写法 <Picture N> / <Video N> / <Audio N>，"
              "以及旧画布的 {{Mixed N}} / {{Audio N}} / (Mixed N)。"
              if is_video else
              "原文里的参考素材标记必须原样保留、编号不要改，两种写法都算标记："
              "<Picture N> 与旧画布的 {{Mixed N}} / {{Picture N}}。")
    body = prompt_ai_templates.task_body(head, task, target, lang, fields, SECTIONS)
    # 技能配方位在 head 之后、素材规则之前：用户额外说明由 head 声明为最高优先级，
    # 技能是这一台机器上「这一步该怎么写」的纪律，压过下面的通用默认规则。
    out = body + prompt_skills.context_prompt(skill) + common
    if facts is not None and facts.materials and task in ("expand", "adapt", "polish"):
        # 图片节点只看图片素材：把音轨/参考视频列进清单，等于邀请模型写口型和音轨。
        use = facts.pictures_only() if target == "image" else facts
        if use.materials:
            rules = FAITH_RULES if fields is None else FAITH_RULES.replace("subject_definitions 里", "正文")
            out += "\n\n" + rules + "\n\n" + prompt_materials.brief(use)
    return out


def _user_message(payload: dict[str, Any], task: str, target: str = "h3",
                  facts: prompt_materials.Facts | None = None) -> str:
    prompt = str(payload.get("prompt") or "").strip()
    lines = ["原始提示词：\n" + prompt]
    refs = payload.get("refs") or []
    if facts is not None and facts.images and task in ("expand", "adapt", "polish"):
        lines.append("附图顺序：P1、P2… 依次对应上面素材清单里的图片（共 %d 张）。"
                     "先逐张核对人物长相 / 发型 / 服装 / 配饰；场景与光线只在附图是实景时"
                     "核对，角色设定图 / 四视图的纯色底板不是场景。再按它们改写提示词。"
                     % len(facts.images))
    elif isinstance(refs, list) and refs:
        rows = [r for r in refs if isinstance(r, dict)]
        if target == "image":
            # 图片节点只报图片素材：清单里列着 .wav/.mp4，模型就会往提示词里写口型与音轨。
            rows = [r for r in rows
                    if str(r.get("kind") or "").strip().lower() in prompt_materials.PICTURE_KINDS]
        names = [str(r.get("name") or "") for r in rows]
        names = [n for n in names if n]
        if names:
            lines.append("可用参考素材：" + "、".join(names[:12]))
    if task in ("expand", "adapt"):
        aspect = str(payload.get("aspect") or "16:9")
        if target in ("h3", "video"):
            seconds = max(1, min(int(payload.get("seconds") or 5), 120))
            lines.append("视频时长 %d 秒；画幅 %s；台词总量不要超过 %d 字。" %
                         (seconds, aspect, max(10, seconds * 5)))
        else:
            # 图片节点只说画幅。以前这里对图片也发「视频时长 5 秒 / 台词不超过 25 字」，
            # 模型于是按视频口径写（补对白、写运镜时间线），正是「图片节点混进视频口径」。
            lines.append("画幅 %s（静态画面，无时长与台词）。" % aspect)
        if task == "adapt":
            src = str(payload.get("source") or "auto")
            lines.append("原文来源口径：" + src + "（auto 表示自动判断）。")
    # 额外说明单独成块放在最后：写在提示词正文里时，模型会把它当「待改写的素材」
    # 稀释掉；独立成块 + system 里的优先级声明，才能压住扩写的自由发挥。
    raw_extra = payload.get("extra")
    extra = raw_extra.strip() if isinstance(raw_extra, str) else ""
    if extra:
        lines.append("【用户额外说明（最高优先级；与原文、附图或默认规则冲突时以此为准）】\n"
                     + extra[:EXTRA_MAX])
    # 网页版对话模型（实测 Gemini）看到「图片模型」加画面描述，会当成出图请求去调它自己的
    # 生图工具：卡一两分钟不出字，或者答非所问地塞一张图。结尾用一句纯文本口径把路堵死。
    lines.append("补充：这是纯文本改写任务，只输出改写后的文字，不要生成图片、视频，"
                 "也不要调用任何绘图/生图工具。")
    return "\n\n".join(lines)


def _strip_translate_notes(text: str) -> str:
    """模型爱在译文前后加「（原文已是英文，按规则译为中文：）」这类旁白。

    用户要的是可以直接替换进提示词框的纯译文，所以只摘掉「整行就是一句括号说明」
    的行；正文里正常的括号（台词提示等）不动。
    """
    notes = re.compile(
        r'(?m)^[ \t]*[（(][^）)\n]{0,80}(?:原文|已是|按规则|翻译|译文|目标语言|无需翻译)'
        r'[^）)\n]{0,80}[）)][ \t]*$')
    out = notes.sub('', str(text or ''))
    return re.sub(r'\n{3,}', '\n\n', out).strip()


def _drop_echoed_source(text: str, source: str) -> str:
    """模型有时先复述原文再给译文。翻译要能直接替换，把开头那段原文摘掉。

    两边都先归一引用写法：`_clean` 已经把译文里的 `{{Audio 1}}` 写成 `<Audio 1>`，
    拿未归一的原文去比前缀会永远对不上，复述段就漏在译文里了。
    """
    out = str(text or "").strip()
    src = prompt_refs.normalize(str(source or "")).strip()
    if not src or not out.startswith(src):
        return out
    rest = out[len(src):].lstrip(" \t\r\n:：-—")
    return rest if rest.strip() else out


def _strip_degrade(text: str) -> tuple[str, list[str]]:
    """摘掉上游「这一轮看不到图」的说明行，并把它变成给用户的提示。

    说明行本身是 `openai_http` 在图片被拒后写进正文的，人看得懂，但它是**对话
    旁白**：留在正文里会被 `_clean` 当提示词写进提示词框。所以这里剥掉，
    改从 `warnings` 回给前端 toast。
    """
    notes = [m.group(0).strip("（）() \t") for m in DEGRADE_RX.finditer(str(text or ""))]
    out = DEGRADE_RX.sub("", str(text or ""))
    return re.sub(r"\n{3,}", "\n\n", out).strip(), notes


def _clean(text: str, task: str, target: str, fields=None) -> str:
    # 兜底：不管上游是哪条 provider、有没有人忘了解码信封，进提示词框的都只能是正文。
    out = plain_text(str(text or "")).strip()
    out = re.sub(r'^\s*```[a-z]*\s*', '', out, flags=re.I)
    out = re.sub(r'\s*```\s*$', '', out)
    if fields is not None:
        if fields and not film_lab.check_fields(out, fields, SECTIONS):
            raise HTTPException(502, "请检查模型输出字段的顺序和内容：" + " / ".join(fields))
    # 只有 H3 改写类任务才强制要求六段式；通用视频模型（如 Seedance 2.0 / Kling / Wan）
    # 与翻译/润色都不强套六段式字段。
    elif target == "h3" and task in ("adapt", "expand"):
        first = out.find(SECTIONS[0])
        if first > 0:
            out = out[first:]
        for key in SECTIONS:
            out = re.sub(r'(?im)^\s*' + key + r'\s*[:：]', key + ':', out)
        missing = [k for k in SECTIONS if not re.search(r'(?im)^\s*' + k + r'\s*:', out)]
        if missing:
            raise HTTPException(status_code=502, detail="模型返回缺少 " + " / ".join(missing) + "，请重试")
    if task == "translate":
        out = _strip_translate_notes(out)
    out = out.strip()
    if not out:
        raise HTTPException(status_code=502, detail="模型没有返回提示词内容")
    # 改写结果统一成引擎写法：模型会把原文里的 `{{Audio 1}}` / `(Mixed 2)` 原样抄回来，
    # 也可能自己换一种变体。旧写法在画布上照样显示、提交时也照样改写（prompt_refs），
    # 但**这一份新写进去的**用 `<Audio 1>` —— 否则跨节点复制、导出到新画布时
    # 会退化成纯文本，音频/参考图的指向就断了。改写只做写法归一，不动编号。
    out = prompt_refs.normalize(out)
    if len(out) > 8000:
        if fields is not None:
            raise HTTPException(502, "视频提示词超过 8000 字，请按镜头拆分后再试")
        out = out[:8000].rstrip()
    return out


def _vision_pick(agent: dict[str, Any], model: str,
                 facts: prompt_materials.Facts) -> tuple[str, str, bool]:
    """带图时确认这个模型真能吃图。返回 ``(模型, 给用户的说明, 能不能发图)``。

    为什么敢替用户换模型：扩写的全部价值就是「按参考图写」。选中的模型看不了图
    却照样发，模型就会拿一句话硬编场景 —— 正是这次要修的毛病。所以只要同一个
    助手里有能看图的型号就换过去，并明确告知换过。
    """
    if not facts.images:
        return model, "", False
    if agent_vision.supports_images(agent, model):
        return model, "", True
    alt = next((str(m).strip() for m in (agent.get("models") or [])
                if str(m or "").strip() and agent_vision.supports_images(agent, m)), "")
    if alt:
        return alt, "当前模型看不了图，本次改用 %s 读取参考图" % alt, True
    return model, "当前模型看不了图，参考图没能送到模型眼前，扩写可能与实际画面不符", False


async def _stream_text(agent: dict[str, Any], message: str, model: str, system: str,
                       images: list[str]) -> str:
    """跑一次流式请求。老 provider（以及测试里的假 provider）没有 images 参数就不传。"""
    kwargs: dict[str, Any] = {}
    if images:
        try:
            from inspect import signature
            if "images" in signature(providers.stream).parameters:
                kwargs["images"] = images
        except (TypeError, ValueError):
            pass
    chunks: list[str] = []
    async for chunk in providers.stream(agent, message, [], model, system, **kwargs):
        chunks.append(str(chunk or ""))
    # provider 的流里除了正文还夹着「信封」（思考过程 / 步骤卡 / 降级说明）。
    # 直接 join 就是把 {"type":"thinking"} 当提示词写进节点——推理模型下尤其致命：
    # 思考增量几百字一条，8000 字上限先被它吃满，真正的改写结果反而被截掉。
    return plain_text("".join(chunks))


async def _generate(agent: dict[str, Any], model: str, payload: dict[str, Any], task: str,
                    target: str, facts: prompt_materials.Facts,
                    skill: dict[str, Any] | None = None,
                    gen_model: dict[str, str] | None = None,
                    ) -> tuple[str, list[str], list[str]]:
    """要一次；素材没用全就补一句话再要一次（最多两次，第二次仍缺就认第一次）。

    返回 ``(提示词, 没用上的素材, 上游降级说明)``。
    """
    fields = film_lab.video_fields(skill, task, target, payload, facts, SECTIONS, EXTRA_MAX)
    system = _system(task, target, str(payload.get("source") or "auto"),
                     str(payload.get("lang") or "auto"), facts, skill, fields, gen_model)
    message = _user_message(payload, task, target, facts)
    images = list(facts.images)
    raw = await _stream_text(agent, message, model, system, images)
    raw, notes = _strip_degrade(raw)
    text = _clean(raw, task, target, fields)
    # 视频（H3 / 通用视频）改写都用 `<Picture N>` / `<Audio N>` 语法，检查素材覆盖率；
    # 图片提示词多为自然语言，翻译/润色不强行重跑。
    if target not in ("h3", "video") or task not in ("expand", "adapt"):
        return text, [], notes
    missing = prompt_materials.coverage(text, facts)
    if not missing:
        return text, [], notes
    picture_use = ("写进 subject_definitions 并参与画面"
                   if fields is None and target == "h3" else "按原编号参与画面")
    retry = message + ("\n\n上一次的改写漏掉了这些已接入的素材：%s。"
                       "这次必须把它们全部用上（图片%s，"
                       "音频挂到口型/音轨）。" % ("、".join(missing), picture_use))
    try:
        again, more = _strip_degrade(await _stream_text(agent, retry, model, system, images))
        notes += more
        text2 = _clean(again, task, target, fields)
    except HTTPException:
        text2 = ""
    if text2 and not prompt_materials.coverage(text2, facts):
        return text2, [], notes
    return text, missing, notes


@router.post("/api/prompt-tasks")
async def prompt_task(payload: dict = Body(default={})):
    """一次性提示词改写：成功返回 {"text": ...}，失败返回人话 400/502。"""
    task = str((payload or {}).get("task") or "").strip().lower()
    if task not in TASKS:
        raise HTTPException(status_code=400, detail="不支持的提示词任务：" + (task or "(空)"))
    src = str(payload.get("prompt") or "").strip()
    if not src:
        raise HTTPException(status_code=400, detail="提示词是空的")
    if len(src) > 12000:
        raise HTTPException(status_code=400, detail="提示词太长（上限 12000 字），先精简再改写")
    target = str(payload.get("target") or "h3").strip().lower()
    if target not in ("h3", "video", "image", "audio"):
        target = "h3"
    gen_model = _model_info(payload.get("gen_model"))
    # 兼容老调用方：未传 gen_model 且 task=adapt&target=image 时保持 H3 语义；
    # 新前端对非 H3 视频模型（如豆包 Seedance 2.0 / Kling / Wan）会显式传 target="video"。
    if task == "adapt" and target == "image" and not gen_model["id"]:
        target = "h3"
    agent, model = _pick(str(payload.get("provider") or ""), str(payload.get("model") or ""))
    # 提示词改写是纯文本任务：关掉 function calling，避免模型顺手去建节点；
    # 标记 prompt_only 以便网页版通道走单轮新对话、不混入画布助手人设。
    safe_agent = dict(agent)
    safe_agent["native_tools"] = False
    safe_agent["prompt_only"] = True
    # 翻译只动文字不需要像素；扩写 / 适配 / 润色在节点带有参考图时都要把图送给模型看。
    facts = prompt_materials.Facts()
    if task in ("expand", "adapt", "polish") and (payload.get("refs") or []):
        facts = await asyncio.to_thread(prompt_materials.collect, payload.get("refs") or [])
    # 技能按「显式 skill_id → 全局默认 → auto 场景匹配」挑；翻译/润色不改事实，
    # 也允许挂技能（配方写的是文风纪律），但传错 id 就当没指定，不让一次改写失败。
    # auto 匹配只在用户技能库（installed）里找；voice-design 这类还没「装入内置」的
    # 技能走 on_demand 兜底——否则音色节点没点名时拿不到音色配方，七维纪律整个失效。
    skill = prompt_skills.select(str(payload.get("skill_id") or ""), target, task)
    if skill is None and target == "audio" and task in ("expand", "adapt", "polish"):
        skill = next((r for r in prompt_skills.all_skills()
                      if r.get("id") == "voice-design" and not r.get("installed", True)),
                     None)
    warnings: list[str] = []
    try:
        model, note, can_see = _vision_pick(safe_agent, model, facts)
        if note:
            warnings.append(note)
        if facts.images and not can_see:
            facts.images = []
        text, missing, degraded = await _generate(
            safe_agent, model, payload, task, target, facts, skill, gen_model)
        warnings.extend(degraded)
        if task == "translate":
            text = _drop_echoed_source(text, src)
    except providers.ProviderError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    if missing:
        warnings.append("这次扩写没用上 " + "、".join(missing) + "，生成时这几份参考会被忽略")
    # 原文带着 <Picture 1> / {{Mixed 2}} 这类指向，改写后一个都不剩：素材白接、
    # 口型对不上。这不是致命错误（用户可以自己补），但必须说出来。
    if prompt_refs.refs_lost(src, text):
        warnings.append("改写结果没有保留参考素材的标记（<Picture N> / <Audio N>），"
                        "参考素材这次不会生效，可以点「还原」重试或手动补回")
    return {"text": text, "task": task, "provider": str(agent.get("id") or ""), "model": model,
            "skill": str(skill.get("id") or "") if skill else "",
            "refs": facts.as_dict(), "warnings": warnings}
