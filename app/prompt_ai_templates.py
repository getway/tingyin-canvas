# -*- coding: utf-8 -*-
"""提示词 AI 改写的任务模板（从 routes_prompt_ai 拆出，保持 R11 体积上限）。"""
from __future__ import annotations

from typing import Any

from . import film_lab

_ADAPT_BODY = {
    "audio": (
        "\n任务：把任意来源的音色需求适配成结构化音色描述："
        "按「性别+年龄段 → 音高 → 音色质感 → 语速 → 情绪基调 → 收音方式（可选）→ 口音风格（可选）」"
        "逐项补齐，句序与该顺序一致；原文缺的维度按整体意图补最常见的一项，"
        "互相矛盾的修饰合并成一个方向。不点名真实人物，不写台词，30–80 字。"
    ),
    "video": (
        "\n任务：把原文改写/适配成适合当前视频模型的流畅镜头提示词。"
        "如果原文是 H3 六段式或碎片标签，请融合成自然连贯的视频描述："
        "先明确主体外观（严格按 <Picture N> 锁定）与场景环境，再按时间顺序写清动作、"
        "表情、运镜、景别与光影；如有台词或音频参考，自然融入台词（用中文「」标出）与声音氛围。"
        "不要保留 subject_definitions / summary / retention_analysis 等 H3 字段名，不要超出原文事实。"
    ),
}

_POLISH_BODY = {
    "image": (
        "\n任务：按当前图片模型口径润色提示词，让主体、动作、环境、光线与画风的描述"
        "更准确具体，语序更顺。保持单段自然语言，不新增事实、不增删参考标记，"
        "不要引入时长、台词、音轨、分镜编号或六段式字段，长度与原文相近。"
    ),
    "audio": (
        "\n任务：按音色生成模型口径润色音色描述，让每个听感维度（性别年龄/音高/质感/"
        "语速/情绪/收音）都可听、可验证，去掉空词与互相矛盾的修饰。"
        "保持单段自然语言，不新增事实，长度与原文相近。"
    ),
    "video": (
        "\n任务：按当前视频模型口径润色提示词，让动作动词更准确、镜头运动与光影更有画面感。"
        "保持原文自然流畅的结构（不要把自然段落硬改成 H3 六段式字段），"
        "不新增事实、不增删参考标记，长度与原文相近。"
    ),
    "default": (
        "\n任务：润色提示词，让动词更准确、镜头描述更具体、结构更清晰。"
        "原文是六段式时，字段名与行序必须原样保留；不新增事实、不增删参考标记，"
        "长度与原文相近。"
    ),
}

_EXPAND_BODY = {
    "image": (
        "\n任务：把简短想法扩写成一条适合当前图片模型的提示词，"
        "写清主体、动作、环境、光线、镜头与画风，控制在 120-320 字。"
        "这是**静态画面**：输出一段自然语言，不要分段、不要写字段名"
        "（六段式只用于 H3 视频），不要出现时长、台词、音轨、运镜编号。"
    ),
    "audio": (
        "\n任务：把简短想法扩写成音色生成模型能精准还原的音色描述。"
        "按七维写：性别+年龄段（必填，缺了必跑偏）、音高、音色质感、语速、情绪基调、"
        "收音方式与距离（可选）、口音风格（可选），30–80 字，单段自然语言。"
        "只写听得到的属性，不写长相穿着、不点名真实人物、不出现台词本身；"
        "用户原文里给了参考音频时，音色本体由参考音频决定，只补情绪与语速，不重写音色。"
    ),
    "video": (
        "\n任务：把简短想法扩写成适合当前视频模型的连贯镜头提示词。"
        "写清主体（外貌服装严格按 <Picture N> 锁定）、场景环境、逐镜头动作与运镜节奏、"
        "光影氛围与必要声音/台词（台词用中文「」标出）。"
        "输出自然流畅的分段或单段视频描述，不要输出 H3 六段式英文字段名，不要超出原文已有事实。"
    ),
}

_LANG_NAME = {"zh": "简体中文", "en": "英文", "auto": "与原文相反的语言（中文翻英文，其它翻中文）"}


def task_body(head: str, task: str, target: str, lang: str,
              fields: Any, sections: list[str]) -> str:
    """按 task × target 返回系统提示词主体段。"""
    if fields is not None:
        return head + film_lab.output_rule(fields)
    if task == "adapt":
        if target in _ADAPT_BODY:
            return head + _ADAPT_BODY[target]
        return (
            head + "\n把任意来源的提示词改写成 H3 六段式，严格按下面六行输出，"
            "字段名用半角冒号：\n" + "\n".join(k + ":" for k in sections) +
            "\nsubject_definitions 写人物/实体定义；summary 写一句话梗概；"
            "retention_analysis 写前 3 秒留存钩子；detailed_description 写逐镜头动作与光影；"
            "overall_soundscape 写环境声；non_diegetic_music 写配乐。"
            "台词必须用中文「」标出，不要超出原文已有的信息。"
        )
    if task == "translate":
        where = _LANG_NAME.get(lang, "简体中文")
        return (
            head + "\n任务：只做翻译，不扩写、不润色、不解释。目标语言：" + where +
            "。保留原有段落结构、换行、标点风格与台词引号。"
            "只输出译文本身：不要复述原文，不要加「译文：」之类的标签或括号说明。"
        )
    if task == "polish":
        return head + _POLISH_BODY.get(target, _POLISH_BODY["default"])
    if target in _EXPAND_BODY:
        return head + _EXPAND_BODY[target]
    return (
        head + "\n任务：把简短想法扩写成 H3 六段式提示词，严格按下面六行输出，"
        "字段名用半角冒号：\n" + "\n".join(k + ":" for k in sections) +
        "\n台词用中文「」标出，不要超出原文已有的信息。"
    )
