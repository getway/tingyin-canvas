# -*- coding: utf-8 -*-
"""Tela Studio 通道的配置、模型契约与请求校验（HTTP 执行在 `tela_runner.py`）。

Tela Studio（getway/Tela-H3-Studio）是 `sfumato-ai/tela` 引擎的本机 Web 工作台
（FastAPI，127.0.0.1:17860）。与 `native`（直调 tela.exe CLI）的关系：同一个
引擎、同一张卡，共用 `tela_lock.LOCK` 串行；区别在覆盖面 —— Tela Studio 自带
参数编译 / 单并发队列 / 模型管理 / 产物 .meta.json，这一层只做「画布契约 ↔
Tela 请求字段」的翻译，不重写它的编译层。

配置：`data/tela_studio.json` → `{"enabled": true, "base": "http://127.0.0.1:17860"}`；
环境变量 `SIMPLE_TELA_STUDIO_BASE` 覆写地址并视同启用。Tela Studio 的 HTTP 面只绑
回环、无鉴权，这里也只接受回环地址（跨机请走它的 MCP 面，不经这一层）。
"""
from __future__ import annotations

import json
from pathlib import Path

from . import config, prompt_refs

FILE_NAME = "tela_studio.json"
DEFAULT_BASE = "http://127.0.0.1:17860"
PROVIDER = {"id": "tela-studio", "label": "Tela Studio", "adapter": "tela-studio",
            "enabled": True, "billing": "free", "source_kind": "local", "base": ""}


def settings_path() -> Path:
    return config.DATA_DIR / FILE_NAME


def settings() -> dict:
    try:
        data = json.loads(settings_path().read_text(encoding="utf8"))
        return data if isinstance(data, dict) else {}
    except (ValueError, OSError):
        return {}


def base() -> str:
    raw = config.env("TELA_STUDIO_BASE") or str(settings().get("base") or "")
    return (raw or DEFAULT_BASE).strip().rstrip("/")


def enabled() -> bool:
    return bool(settings().get("enabled")) or bool(config.env("TELA_STUDIO_BASE"))


def provider_row() -> dict:
    return {**PROVIDER, "base": base()}


def _select(label, options, default):
    return {"type": "select", "label": label, "options": list(options), "default": default}


MODELS: dict[str, dict] = {  # hardcode-ok: Tela Studio 的固定 HTTP 契约（每个模型对 1 个 body 拼装器），无外部目录可读
    "video": {
        "label": "Tela Studio · 视频生成", "mode": "video", "kind": "video-generic",
        "inputs": {"images": {"max": 9}, "videos": {"max": 1}, "audios": {"max": 1}},
        "params": {
            "prompt": {"type": "text", "label": "提示词", "required": True},
            "submode": {"type": "select", "label": "生成模式",
                        "options": [{"value": "standard", "label": "文生 / 单图"},
                                    {"value": "multiref", "label": "多参合拍"},
                                    {"value": "fl2va", "label": "首尾帧"}],
                        "default": "standard",
                        "hint": "单图走单图参考；上游有多张图 / 视频 / 音频时自动按多参合拍执行"},
            "aspect_ratio": _select("画幅", ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"], "16:9"),
            "megapixels": _select("分辨率档", ["0.4", "0.5", "0.7", "0.98", "1.5", "2.0"], "0.98"),
            # Tela 自身按 1–600 秒收（MCP 校验 1.0–600.0）；超过 22 秒它会自动拆上下文窗口
            "seconds": {"type": "number", "label": "时长（秒）", "default": 5, "min": 1, "max": 600},
            "steps": _select("采样步数", [0, 4, 6, 8, 12, 20, 25], 0),
            "cfg": {"type": "number", "label": "CFG", "default": 1.0, "min": 0, "max": 10},
            "seed": {"type": "int", "label": "种子", "default": -1, "min": -1, "max": 4294967295},
        },
    },
    "swap": {
        "label": "Tela Studio · 视频换人", "mode": "video", "kind": "video-generic",
        "inputs": {"images": {"max": 7}, "videos": {"max": 1}},
        "params": {
            "prompt": {"type": "text", "label": "补充提示词（可选）"},
            "swap_engine": _select("换人引擎", ["ref2va", "viggle_swap", "viggle_edit"], "ref2va"),
            "aspect_ratio": _select("画幅", ["auto", "16:9", "9:16", "1:1", "21:9"], "auto"),
            "megapixels": _select("分辨率档", ["auto", "0.4", "0.5", "0.7", "0.98"], "auto"),
            "duration_mode": _select("时长模式", ["preview_5s", "full"], "preview_5s"),
            "seed": {"type": "int", "label": "种子", "default": -1, "min": -1, "max": 4294967295},
        },
    },
    "image": {
        "label": "Tela Studio · 图片生成", "mode": "image", "kind": "image",
        "inputs": {"images": {"max": 9}},
        "params": {
            "prompt": {"type": "text", "label": "提示词", "required": True},
            "aspect_ratio": _select("画幅", ["1:1", "16:9", "9:16", "4:3", "3:4"], "1:1"),
            "megapixels": _select("分辨率档", ["4mp", "8mp", "16mp"], "4mp"),
            "steps": _select("采样步数", [0, 6, 12, 20, 25], 0),
            "cfg": {"type": "number", "label": "CFG", "default": 1.0, "min": 0, "max": 10},
            "seed": {"type": "int", "label": "种子", "default": -1, "min": -1, "max": 4294967295},
        },
    },
}
for _mode, _bucket, _word in (("image", "images", "图片"), ("video", "videos", "视频")):
    MODELS["upscale-" + _mode] = {
        "label": "Tela Studio · 超分修复 · " + _word, "mode": _mode, "kind": "upscale",
        "inputs": {_bucket: {"max": 1, "required": True, "slots": ["source"]}},
        "params": {
            "upscaler": _select("超分模型", ["relayvsr", "relayvsr-x2", "seedvr2-3b", "seedvr2-7b"],
                                "relayvsr"),
            "scale": {"type": "number", "label": "放大倍数", "default": 2.0, "min": 1, "max": 4},
            "seed": {"type": "int", "label": "种子", "default": -1, "min": -1, "max": 4294967295},
        },
    }


def rows() -> list[dict]:
    if not enabled():
        return []
    return [{"id": "tela-studio/" + key, "provider": "tela-studio", "label": spec["label"],
             "source_kind": "local", "mode": spec["mode"], "kind": spec["kind"],
             "capability": spec["mode"], "enabled": True, "inputs": spec["inputs"],
             "params": spec["params"]} for key, spec in MODELS.items()]


def _option_value(option):
    """下拉选项可以是裸值，也可以是 {"value", "label"}；校验只认 value。"""
    return option.get("value") if isinstance(option, dict) else option


def _check_params(model: dict, params: dict) -> dict:
    if not isinstance(params, dict) or params.keys() - model["params"].keys():
        raise ValueError("包含 Tela Studio 模型不支持的参数")
    checked = {}
    for name, spec in model["params"].items():
        if name == "prompt":
            continue
        value = params.get(name, spec.get("default"))
        kind = str(spec.get("type") or "")
        if kind == "select":
            options = {str(_option_value(v)): _option_value(v) for v in spec["options"]}
            if str(value) not in options:
                raise ValueError("不支持的" + spec["label"])
            checked[name] = options[str(value)]
        elif kind == "int":
            text = str(value).strip()
            if name == "seed":
                if not text.lstrip("-").isdecimal():
                    raise ValueError(spec["label"] + "必须是整数")
                number = int(text)
                if not -1 <= number <= 4294967295:
                    raise ValueError("种子超出范围（-1–4294967295，-1 表示随机）")
            else:
                try:
                    as_float = float(value)
                except (TypeError, ValueError):
                    raise ValueError(spec["label"] + "必须是整数") from None
                if not as_float.is_integer():
                    raise ValueError(spec["label"] + "必须是整数")
                number = int(as_float)
            checked[name] = number
        elif kind == "number":
            try:
                number = float(value)
            except (TypeError, ValueError):
                raise ValueError(spec["label"] + "必须是数字") from None
            if number < spec.get("min", float("-inf")) or number > spec.get("max", float("inf")):
                raise ValueError(spec["label"] + "超出范围")
            checked[name] = number
        else:
            checked[name] = value
    return checked


def _check_refs(model: dict, refs: dict, key: str) -> dict:
    if refs is None:
        refs = {}
    if not isinstance(refs, dict):
        raise ValueError("素材必须按类型分组")
    result: dict[str, list[str]] = {}
    names = {"images": "图片", "videos": "视频", "audios": "音频"}
    for bucket in ("images", "videos", "audios"):
        values = refs.get(bucket) or []
        if not isinstance(values, list):
            raise ValueError("素材必须按类型分组")
        spec = model["inputs"].get(bucket)
        if values and not spec:
            raise ValueError("这个模型不收" + names[bucket] + "素材")
        if values and len(values) > int(spec.get("max") or 0):
            raise ValueError(f"{names[bucket]}最多 {spec['max']} 份")
        urls = []
        for item in values:
            url = (item.get("url") or item.get("name")) if isinstance(item, dict) else item
            if not isinstance(url, str) or not url:
                raise ValueError("素材地址无效")
            urls.append(url)
        if urls:
            result[bucket] = urls
    if key == "swap":
        if not result.get("videos"):
            raise ValueError("视频换人需要一段驱动视频（videos 参考素材）")
        if not result.get("images"):
            raise ValueError("视频换人需要 1 张角色图（images 第一张）")
    if model["kind"] == "upscale":
        bucket = "images" if model["mode"] == "image" else "videos"
        if not result.get(bucket):
            raise ValueError("超分修复需要一份" + names[bucket] + "素材")
    return result


def _check_submode(key: str, params: dict, refs: dict) -> None:
    if key != "video":
        return
    submode = params["submode"]
    if submode == "fl2va":
        if refs.get("videos") or refs.get("audios"):
            raise ValueError("首尾帧模式只收图片素材")
        if not 1 <= len(refs.get("images") or []) <= 2:
            raise ValueError("首尾帧模式需要 1–2 张图片（第一张首帧，第二张尾帧）")
    elif submode == "multiref" and not any(refs.get(b) for b in ("images", "videos", "audios")):
        raise ValueError("多参模式至少需要一份参考素材")


def build(mid: str, payload: dict) -> dict:
    key = mid.removeprefix("tela-studio/")
    if mid != "tela-studio/" + key or key not in MODELS:
        raise ValueError("未知的 Tela Studio 模型：请刷新模型列表")
    model = MODELS[key]
    params = payload.get("params") if isinstance(payload.get("params"), dict) else {}
    checked = _check_params(model, params)
    refs = _check_refs(model, payload.get("refs") or {}, key)
    prompt = str(payload.get("prompt") or params.get("prompt") or "").strip()
    if model["kind"] != "upscale" and key != "swap" and not prompt:
        raise ValueError("请填写提示词")
    # 画布的 `{{Mixed N}}` 必须换成 Tela（H3）认的 `<Picture N>`：字面发过去
    # 它既不当引用、还会按「没写标签」再套一层 Using multimodal references。
    if payload.get("ref_convert") is not False:
        prompt = prompt_refs.normalize(prompt)
    _check_submode(key, checked, refs)
    return {"provider": "tela-studio", "model_id": mid, "model_key": key, "type": model["mode"],
            "prompt": prompt, "params": checked, "refs": refs,
            "snapshot": payload.get("snapshot") or {}, "client_id": payload.get("client_id", "")}
