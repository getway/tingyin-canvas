# -*- coding: utf-8 -*-
"""附件类型判定：这条附件是图片 / 视频 / 音频 / 文本 / 文档 / 其它。

只有标准库依赖。`agent_files`（附件处理）与 `agent_vision`（看图）都要它，而后者
要调前者的抽帧 —— 把判定下沉成叶子模块，两边都能直接 import。`agent_files` 仍然
导出同名符号，老调用方一行不用改。
"""
from __future__ import annotations

from pathlib import Path
from typing import Any

# 文本：直接读正文。上限不是磁盘限制，是上下文预算——一个 200KB 的日志塞进去，
# 模型会把整轮注意力花在日志上，用户原本的问题反而没人回答。
TEXT_SUFFIXES = {
    ".txt", ".md", ".markdown", ".rst", ".log", ".csv", ".tsv", ".json", ".jsonl",
    ".yaml", ".yml", ".toml", ".ini", ".cfg", ".xml", ".html", ".htm", ".css",
    ".js", ".ts", ".py", ".sh", ".bat", ".sql", ".srt", ".vtt", ".ass", ".lrc",
}
# 文档：用户从 Word / WPS 里直接拖出来的稿子。剧本和提示词合集几乎都是 docx，
# 只按纯文本处理等于「明明传了稿子，助手一个字没看到」。
DOC_SUFFIXES = {".docx", ".doc", ".pdf"}
VIDEO_SUFFIXES = {".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi", ".flv", ".wmv", ".mpg", ".mpeg"}
AUDIO_SUFFIXES = {".wav", ".mp3", ".m4a", ".aac", ".flac", ".ogg", ".opus", ".wma", ".amr"}
IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".tif", ".tiff"}

IMAGE_KINDS = ("image", "img", "picture", "photo")
VIDEO_KINDS = ("video", "movie", "clip")
AUDIO_KINDS = ("audio", "voice", "sound", "music")

# 模型名里出现这些片段的，按「能看图」处理（无上游 input_modalities 时的启发式兜底）。
# 放在叶子模块里，`agent_vision` 与 `vendor_catalog` 共用同一份口径，避免两套判断或循环导入。
VISION_HINTS = (
    "vision", "vl-", "-vl", "-4o", "4.1", "omni", "flash", "gemini",
    "glm-4v", "glm-5v", "llava", "pixtral", "minicpm-v", "internvl", "step-1v",
)


def is_vision_name(name: str) -> bool:
    """按模型名启发式判断是否支持图片输入。"""
    low = str(name or "").strip().lower()
    return bool(low) and any(hint in low for hint in VISION_HINTS)


def kind_of(item: dict[str, Any]) -> str:
    """这条附件到底是什么。前端给的 `kind` 优先，缺了才按后缀猜。

    为什么不能只信 kind：老记录里 `kind` 是 "file"（上传接口的兜底值），
    而文件名是 `.mp4`。信 kind 会把一段视频当「其它文件」处理，连抽帧都不做。
    反过来只按后缀也不行：剪贴板粘进来的图有时没有扩展名。
    """
    raw = str((item or {}).get("kind") or "").strip().lower()
    if raw in IMAGE_KINDS:
        return "image"
    if raw in VIDEO_KINDS:
        return "video"
    if raw in AUDIO_KINDS:
        return "audio"
    name = str((item or {}).get("name") or (item or {}).get("filename") or "")
    suffix = Path(name).suffix.lower()
    if suffix in VIDEO_SUFFIXES:
        return "video"
    if suffix in AUDIO_SUFFIXES:
        return "audio"
    if suffix in TEXT_SUFFIXES:
        return "text"
    if suffix in DOC_SUFFIXES:
        return "doc"
    if suffix in IMAGE_SUFFIXES:
        return "image"
    return "file"
