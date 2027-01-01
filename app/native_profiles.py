"""内置任务与独立渲染方式的对应关系。保留原模板，替代路径由用户选取。"""
from PIL import Image, ImageOps

VIDEO = {"extend": "视频接续", "sync": "音轨驱动", "sync-extend": "带音轨接续",
         "windows": "分窗长视频"}
IMAGE = {"paint": "局部重绘 · 底图和蒙版", "erase": "移除 · 底图和蒙版", "expand": "居中扩图"}
ROUTES = {
    "h3-lossless": ("video", "参考生成，采样配置不同"),
    "h3-anchor": ("extend", "用前段视频接续"),
    "h3-lipsync": ("sync", "音轨驱动，不保证逐帧口型"),
    "h3-lipsync-anchor": ("sync-extend", "音轨驱动，前段只取画面"),
    "h3-continuum": ("windows", "分窗替代，最长 30 秒"),
    "h3-full-single": ("video", "多图参考生成"),
    "h3-pika-singularity-dual": ("video", "双采保留原工作流，需自备模型映射"),
    "qwen21-turbo-t2i": ("image", "替代模型"),
    "moss-t2i": ("image", "替代模型"),
    "qwen21-turbo-edit": ("edit", "替代模型，最多四张图"),
    "qwen21-turbo-inpaint": ("paint", "替代模型，白色区域重绘"),
    "qwen21-turbo-remove": ("erase", "替代模型，白色区域移除"),
    "qwen21-turbo-outpaint": ("expand", "替代模型，中心保留原图"),
    "audio-voiceclone-qwen3": ("audio", "参考音频生成，不等价于音色克隆"),
    "krea2-character": ("image", "替代生图，不加载原模板微调权重"),
    "krea2-scene": ("image", "替代生图，不加载原模板微调权重"),
    "upscale-esrgan": ("/image", "替代超分"),
    "upscale-vosr2-seedvr2": ("/image", "单模型修复"),
    "upscale-kandinsky-sr2": ("/image", "替代超分"),
    "vsr-kandinsky-sr2": ("/video", "替代视频超分"),
    "vsr-flashvsr": ("/video", "替代视频超分，FlashVSR 快档"),
    "vsr-relayvsr-x2": ("/video", "替代视频超分，RelayVSR 2x"),
    "vsr-relayvsr-x4": ("/video", "替代视频超分，RelayVSR 4x"),
    "vsr-seedvr2": ("/video", "替代视频超分，SeedVR2"),
}


def routes(apps, models):
    result = []
    for app in apps:
        target, note = ROUTES.get(app["id"].removeprefix("builtin/"), ("", "保留原工作流"))
        options = []
        for key, label in models:
            if key == target or (target.startswith("/") and key.endswith(target)):
                options.append(label)
        result.append(dict(id=app["id"], label=app["label"], options=options, note=note))
    return result


def describe(key, base):
    base["id"] = "native/" + key
    base["label"] = "独立 · " + (VIDEO.get(key) or IMAGE[key])
    if key in IMAGE:
        count = 1 if key == "expand" else 2
        base["inputs"] = {"images": {"min": 1, "max": count, "required": True, "slots": ["source"]}}
        if key == "expand":
            for side, label in zip(("left", "right", "top", "bottom"), "左右上下"):
                base["params"]["c_pad_" + side] = dict(type="int", label=label + "侧扩展百分比",
                                                      min=-90, max=500, default=17)
    if "extend" in key:
        base["inputs"]["videos"].update(required=True, min=1)
    if key.startswith("sync"):
        base["inputs"]["audios"].update(required=True, min=1)
    return base


def _canvas(key, refs, folder, size, media, params):
    source = media(refs["images"][0], "image")
    width, height = map(int, size.split("x"))
    with Image.open(source) as original:
        image = ImageOps.exif_transpose(original).convert("RGB")
        if key == "expand":
            left, right, top, bottom = [params["c_pad_" + s] for s in ("left", "right", "top", "bottom")]
            if min(100 + left + right, 100 + top + bottom) < 25:
                raise ValueError("扩图保留的区域太小")
            w = round(width * 100 / (100 + left + right))
            h = round(height * 100 / (100 + top + bottom))
            scaled = image.resize((w, h))
            canvas = Image.new("RGB", (width, height))
            mask = Image.new("L", canvas.size, 255)
            x, y = round(left * w / 100), round(top * h / 100)
            canvas.paste(scaled, (x, y))
            mask.paste(0, (x, y, x + scaled.width, y + scaled.height))
        else:
            canvas = image.resize((width, height))
            if len(refs["images"]) == 1:
                if "A" not in original.getbands():
                    raise ValueError("需要带透明选区的底图，或另接一张黑白蒙版")
                mask = ImageOps.invert(original.getchannel("A")).resize(canvas.size)
            else:
                mask = _matte(refs, media, image, canvas)
    if not mask.getbbox():
        raise ValueError("未找到可编辑区域")
    canvas.save(folder / "canvas.png")
    mask.save(folder / "mask.png")
    return ["--canvas", str(folder / "canvas.png"), "--mask", str(folder / "mask.png")]


def _matte(refs, media, image, canvas):
    with Image.open(media(refs["images"][1], "image")) as matte:
        if matte.size != image.size:
            raise ValueError("第二张图必须是与底图同尺寸的黑白蒙版")
        return matte.convert("L").resize(canvas.size)


def arguments(key, req, folder, sizes, media):
    refs = req["refs"].copy()
    if key in IMAGE:
        return _canvas(key, refs, folder, sizes[req["params"]["aspect_ratio"]], media, req["params"])
    args = []
    if key in VIDEO or key in ("video", "audio"):
        args += ["--frames", str(req["params"]["duration"] * 24), "--audio",
                 media(refs.pop("audios")[0], "audio") if key.startswith("sync") else "generate"]
    if key in ("extend", "sync-extend"):
        args += ["--extend", media(refs.pop("videos")[0], "video")
                 + (":no-audio" if key == "sync-extend" else "")]
    if key == "windows":
        args += ["--window-frames", "124", "--window-overlap", "22"]
    for bucket in ("images", "videos", "audios"):
        for url in refs.get(bucket, []):
            args.extend(["--ref", media(url, bucket[:-1])])
    return args
