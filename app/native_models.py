"""本机模型发现和参数契约。只按配置顺序选同一根目录内成套的权重。"""
from __future__ import annotations

import secrets

from . import native_profiles, native_remote, native_setup, procutil, prompt_refs

PROVIDER = {"id": "native", "label": "独立推理", "adapter": "native", "enabled": True,
            "billing": "free", "source_kind": "local", "base": ""}
SIZES = {"16:9": "1024x576", "9:16": "576x1024", "1:1": "768x768",
         "4:3": "896x672", "3:4": "672x896"}
UPSCALE = {"relayvsr": "极速放大", "seedvr2_3b": "高清修复 3B", "seedvr2_7b": "高清修复 7B"}


def _files(root, folder):
    base = root / folder
    if not base.is_dir():
        return []
    return sorted(p for pattern in ("*.safetensors", "*/*.safetensors")
                  for p in base.glob(pattern) if p.is_file() and p.stat().st_size)


def _find(files, *parts):
    return next((p for p in files if all(s in p.stem.lower().replace("-", "_")
                                         for s in parts)), None)


def discover():
    found = {}
    if not native_setup.enabled() or not native_setup.executable():
        return found
    for root in native_setup.roots():
        try:
            for key, path, vae in _scan(root):
                found.setdefault(key, (root, path, vae))
        except OSError:
            continue
    for family, base in ((native_profiles.VIDEO, "video"), (native_profiles.IMAGE, "image")):
        if base in found:
            found.update({key: found[base] for key in family})
    return found


def _scan(root):
    diffusion = _files(root, "diffusion_models")
    vaes = _files(root, "vae")
    encoders = _files(root, "text_encoders")
    if _find(encoders, "qwen", "32b") and _find(vaes, "h3", "video"):
        video = _find(diffusion, "h3", "_ref2va_", "int8") or _find(diffusion, "h3", "ref2va")
        if video and _find(vaes, "h3", "audio"):
            yield "video", video, None
            if procutil.ffmpeg_available():
                yield "audio", video, None
        image = _find(diffusion, "h3", "image") or video
        if image:
            yield "image", image, None
    if _find(encoders, "qwen", "8b") and _find(vaes, "flux2"):
        edit = _find(diffusion, "ideogram", "4")
        if edit:
            yield "edit", edit, None
    up = diffusion + _files(root, "upscale_models")
    for name in UPSCALE:
        weight = _find(up, name)
        vae = _find(vaes, "seedvr2") if name.startswith("seed") else None
        if weight and (vae or name == "relayvsr"):
            for mode in ("image", "video"):
                yield name + "/" + mode, weight, vae


def _select(label, options, default):
    return {"label": label, "type": "select", "options": list(options), "default": default}


def describe(key):
    if key in native_profiles.VIDEO or key in native_profiles.IMAGE:
        return native_profiles.describe(key, describe("video" if key in native_profiles.VIDEO else "image"))
    effect, _, mode = key.partition("/")
    if mode:
        label = UPSCALE[effect] + (" · 视频" if mode == "video" else " · 图片")
        kind = "upscale"
        params = {"c_upscale_factor": _select("放大倍数", ["x2", "x4"], "x2")}
        inputs = {mode + "s": {"max": 1, "required": True, "slots": ["source"]}}
    else:
        mode = "video" if key == "video" else "image"
        kind = "video-generic" if key == "video" else "image"
        label = {"video": "H3 视频", "image": "H3 图片", "audio": "H3 配音与音效", "edit": "Ideogram 4.6 图片编辑"}[key]
        params = {"prompt": {"type": "text", "label": "提示词", "required": True},
                  "aspect_ratio": _select("画幅", SIZES, "16:9" if mode == "video" else "1:1"),
                  "steps": _select("采样步数", [4, 6, 8, 12, 20, 25, 30], 12 if key == "edit" else 20),
                  "seed": {"type": "int", "default": -1, "label": "种子", "min": -1, "max": 4294967295}}
        if mode == "video":
            params["duration"] = {"type": "int", "label": "时长（秒）", "default": 5, "min": 1, "max": 30}
            params["cfg"] = {"type": "number", "label": "CFG", "default": 1.0, "min": 0, "max": 10}
            inputs = {"images": {"max": 9}, "videos": {"max": 1}, "audios": {"max": 1}}
        else:
            inputs = {"images": {"max": 9 if key == "image" else 4}}
    if key == "audio":
        mode = kind = "audio"
        inputs = {"audios": {"max": 1}, "videos": {"max": 1}}
        params.pop("aspect_ratio")
        params["duration"] = {"type": "int", "label": "时长（秒）", "default": 5, "min": 1, "max": 30}
    return {"id": "native/" + key, "provider": "native", "label": "独立 · " + label,
            "source_kind": "local", "mode": mode, "kind": kind, "inputs": inputs,
            "capability": mode, "enabled": True, "params": params}


def supported():
    return ["image", "video", "audio", "edit", *native_profiles.IMAGE, *native_profiles.VIDEO] + [
        name + "/" + mode for name in UPSCALE for mode in ("image", "video")]


def rows():
    result = [describe(key) for key in discover()]
    cfg = native_remote.settings()
    for key in cfg.get("keys", []):
        if key in supported():
            row = describe(key)
            row.update(id="native/" + cfg["prefix"] + key, label="远程 · " + row["label"][5:])
            result.append(row)
    return result


def _refs(model, refs):
    if not isinstance(refs, dict):
        raise ValueError("素材必须按类型分组")
    result = {}
    for name, values in refs.items():
        if not values:
            continue
        spec = model["inputs"].get(name)
        if not spec or not isinstance(values, list) or len(values) > spec["max"]:
            raise ValueError("素材类型或数量与独立模型不符")
        urls = [v.get("url") or v.get("name") if isinstance(v, dict) else v for v in values]
        if not all(isinstance(url, str) and url for url in urls):
            raise ValueError("素材地址无效")
        result[name] = urls
    if model["kind"] == "upscale" and not result:
        raise ValueError("高清放大需要一份原始素材")
    for group, spec in model["inputs"].items():
        if len(result.get(group, [])) < spec.get("min", 0):
            raise ValueError("请按模型要求连接素材：" + model["label"])
    return result


def build(mid, payload):
    key = mid.removeprefix("native/")
    if mid.startswith("native/remote/"):
        key = native_remote.resolve(key, native_remote.settings())
    elif mid != "native/" + key or key not in discover():
        raise ValueError("独立引擎或配套权重不可用，请在设置 → 常规重新检测")
    model = describe(key)
    params = payload.get("params") or {}
    if not isinstance(params, dict) or params.keys() - model["params"].keys():
        raise ValueError("包含独立模型不支持的参数")
    prompt = str(payload.get("prompt") or params.get("prompt") or "").strip()
    if model["kind"] != "upscale" and not prompt:
        raise ValueError("请填写提示词")
    if payload.get("ref_convert") is not False:
        prompt = prompt_refs.normalize(prompt)
    checked = {}
    for name, spec in model["params"].items():
        if name == "prompt":
            continue
        value = params.get(name, spec["default"])
        kind = spec.get("type")
        if name == "seed":
            text = str(value).strip()
            if not text.lstrip("-").isdecimal():
                raise ValueError("种子必须是整数")
            value = int(text)
            if not -1 <= value <= 4294967295:
                raise ValueError("种子超出范围（-1–4294967295，-1 表示随机）")
            checked[name] = value if value > 0 else secrets.randbelow(4294967295) + 1
        elif kind == "int":
            try:
                number = float(value)
            except (TypeError, ValueError):
                raise ValueError(spec["label"] + "必须是整数") from None
            if not number.is_integer():
                raise ValueError(spec["label"] + "必须是整数")
            number = int(number)
            if not spec.get("min", number) <= number <= spec.get("max", number):
                raise ValueError(spec["label"] + "超出范围")
            checked[name] = number
        elif kind == "number":
            try:
                number = float(value)
            except (TypeError, ValueError):
                raise ValueError(spec["label"] + "必须是数字") from None
            if not spec.get("min", number) <= number <= spec.get("max", number):
                raise ValueError(spec["label"] + "超出范围")
            checked[name] = number
        else:
            options = {str(v): v for v in spec["options"]}
            if str(value) not in options:
                raise ValueError("不支持的" + spec["label"])
            checked[name] = options[str(value)]
    return {"provider": "native", "model_id": mid, "type": model["mode"], "params": checked, "ref_convert": False,
            "prompt": prompt, "refs": _refs(model, payload.get("refs") or {}),
            "snapshot": payload.get("snapshot") or {}, "client_id": payload.get("client_id", "")}
