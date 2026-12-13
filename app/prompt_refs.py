# -*- coding: utf-8 -*-
"""提示词里的参考素材引用：libtv 写法 → H3（ComfyUI）写法。

画布提示词大量使用 libtv 的 `{{Mixed N}}`：

    场景 {{Mixed 1}} - 万米高空云层之上，乌云密布，风流强劲，不时就有打雷闪电；
    持国：{{Mixed 2}} 持国怀抱庞大玉琵琶，须发和飘带

而 MiniMax H3 的工作流只认 `<Picture N>` / `<Video N>` / `<Audio N>`（1-based，
顺序就是该节点上游参考素材的顺序）。两种写法语义一一对应，提交前做一次纯文本改写：

    {{Mixed 1}} → <Picture 1>
    {{Image 1}} / {{Picture 1}} / {{Ref 1}} → <Picture 1>
    {{Video 1}} → <Video 1>
    {{Audio 1}} → <Audio 1>

同一份画布里还能见到**圆括号**的写法（多半是从别处粘进来的）：

    〔悟空 (Mixed 2)〕浮于半空，占据画面中央。
    〔悟空 持国 (Mixed 3)〕横刀在双肩上

语义和双花括号完全一样，也要一起改写；半角 `()` 与全角 `（）` 都认。

另有一种 `@` 写法，是从别的工具/聊天框粘进来的（用户 2026-12-04 报的原话）：

    @image#1:image.png    →  <Picture 1>
    @image#2              →  <Picture 2>
    @video#1 / @audio#1    →  <Video 1> / <Audio 1>

冒号后面只是给人看的文件名，提交前一起吃掉；否则上游 H3 只收到一串
`@image#1:image.png`，参考图等于没接。

**只认白名单标签。** `{{prompt}}`、`{{refs.images.0}}`、`{{task_id}}` 是
api_studio / external_api 的模板占位符，长得一样但语义完全不同，必须原样保留 ——
所以这里不能用「把 {{...}} 全换掉」这种粗暴正则。

改写只在提交那一刻做：画布上显示的、存在 JSON 里的，永远是用户自己写的原文。
"""

from __future__ import annotations

import re
from typing import Any

# 标签 → H3 写法。图片的几种别名是同一件事：第 N 张参考图。
TAGS = {
    "mixed": "Picture",
    "image": "Picture",
    "img": "Picture",
    "picture": "Picture",
    "ref": "Picture",
    "video": "Video",
    "audio": "Audio",
    "voice": "Audio",
}

# H3 目录硬上限是 9 图 / 3 视频 / 3 音频；这里放宽到 32，只为挡住
# `{{Mixed 999}}` 这种明显笔误，真正的越界由调用方按上游素材数量校验。
MAX_INDEX = 32

_REF = re.compile(
    r"\{\{\s*(" + "|".join(sorted(TAGS, key=len, reverse=True)) + r")\s*(\d{1,3})\s*\}\}",
    re.IGNORECASE,
)

# 圆括号写法：`(Mixed 2)` / `（Mixed 2）`。标签必须在白名单里，
# 所以 `(Shot 2)`、`(8s)` 这类正常文本不会被误伤。
_REF_PAREN = re.compile(
    r"[（(]\s*(" + "|".join(sorted(TAGS, key=len, reverse=True)) + r")\s*(\d{1,3})\s*[)）]",
    re.IGNORECASE,
)

_USE = re.compile(r"<\s*(Picture|Video|Audio)\s*(\d{1,3})\s*>", re.IGNORECASE)

# `@image#1:image.png` 这种「别家引用写法」：标签仍是白名单里的那几个，
# `#N` 是编号，冒号后面是可选的展示文件名（只在看起来像文件时才吃掉，
# 免得把 `@image#1：描述…` 后面的正文一起吞了）。
_AT_REF = re.compile(
    r"[@＠]\s*(" + "|".join(sorted(TAGS, key=len, reverse=True)) + r")\s*#\s*(\d{1,3})"
    r"(?:\s*[:：]\s*[^\s，,。；;、]*\.[A-Za-z0-9]{2,5})?",
    re.IGNORECASE,
)

_BUCKET = {"picture": "images", "video": "videos", "audio": "audios"}


def normalize(text: Any) -> str:
    """把 libtv 引用写法改写成 H3 写法；已经是 H3 写法的文本原样返回（幂等）。

    三种写法都认（可以混在一段里）：
        {{Mixed 1}} / （Mixed 1） / (Mixed 1) / @image#1:image.png  →  <Picture 1>
    改写只发生在提交那一刻，画布 JSON 里永远留用户原文。
    """
    if not isinstance(text, str):
        return ""
    # 快速通道：一个括号和 @ 都没有，不可能有引用
    if ("{{" not in text and "(" not in text and "（" not in text
            and "@" not in text and "＠" not in text):
        return text

    def swap(match: "re.Match[str]") -> str:
        tag = TAGS[match.group(1).lower()]
        try:
            index = int(match.group(2))
        except (TypeError, ValueError):
            return match.group(0)
        if index < 1 or index > MAX_INDEX:
            return match.group(0)      # 明显笔误：留住原文，让上层报「超出范围」
        return f"<{tag} {index}>"

    # 三种写法互不重叠，顺序只影响可读性
    return _REF_PAREN.sub(swap, _REF.sub(swap, _AT_REF.sub(swap, text)))


# 目标模型的引用语法。H3 认 `<Picture N>`，Qwen-Image-Edit（Qwen2.1 Turbo 系）
# 的 TextEncodeQwenImage21 只认 `<imageN>` —— 写成 `<Picture 1>` 会被当成正文
# 编码进提示词，三张参考图的「指向」全部失效（实测：多图编辑出来是三个陌生人物）。
STYLES = {
    "image": {"Picture": "image"},
}


def to_style(text: Any, style: str) -> str:
    """把归一化后的 `<Picture N>` 改写成目标模型的引用语法（幂等）。

    `style` 来自目录条目的 `prompt_ref_style`：只有声明过的模型才转，
    没声明的保持 H3 写法 —— 那是绝大多数模板的语法。
    """
    if not isinstance(text, str) or not text:
        return ""
    mapping = STYLES.get(str(style or "").strip().lower())
    if not mapping:
        return text

    def swap(match: "re.Match[str]") -> str:
        tag = match.group(1)
        word = mapping.get(tag)
        if not word:
            return match.group(0)
        return f"<{word}{int(match.group(2))}>"

    return _USE.sub(swap, text)


def usage(text: Any) -> dict[str, list[int]]:
    """文本引用了哪些素材编号（两种写法都认），用于越界校验与「还没引用」提示。"""
    found: dict[str, list[int]] = {"images": [], "videos": [], "audios": []}
    for match in _USE.finditer(normalize(text)):
        bucket = _BUCKET.get(match.group(1).lower())
        if bucket:
            found[bucket].append(int(match.group(2)))
    return found


def has_libtv_refs(text: Any) -> bool:
    """这段提示词里有没有待转换的引用（给前端提示「提交时会自动改写」）。"""
    if not isinstance(text, str):
        return False
    return bool(_REF.search(text) or _REF_PAREN.search(text) or _AT_REF.search(text))


def refs_lost(source: Any, text: Any) -> bool:
    """改写前带着素材引用、改写后一个都不剩：这次生成的参考素材等于白接。

    只比「有没有」，不比编号 —— 三张图并成 `<Picture 1>` 是允许的写法，
    但整段标记消失就是事故（模型把 `<Audio 1>` 抄成了「A1」或干脆删掉，
    上游 H3 收到的是没有任何指向的正文，口型对不上就是这么来的）。
    """
    if not isinstance(source, str) or not source:
        return False
    if not any(usage(source).values()):
        return False
    return not any(usage(text).values())
