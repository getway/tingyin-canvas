"""本地独立推理，单卡串行。子进程参数只使用重新校验后的契约值。"""
from __future__ import annotations

import os
import wave
import tempfile
import time
from pathlib import Path

from PIL import Image

from . import config, media, native_models, native_profiles, native_remote, native_setup, procutil
from .tela_lock import LOCK as _DEVICE


def _media(url, kind):
    path = media.resolve_ref(url)
    roots = [config.INPUT_DIR, config.OUTPUT_DIR, *config.LEGACY_ASSET_ROOTS]
    if (not path or not path.is_file() or config.kind_of(path.name) != kind
            or not any(path.resolve().is_relative_to(root.resolve()) for root in roots)):
        raise ValueError("请先把素材上传到本地画布，或检查素材类型")
    return str(path.resolve())


def _command(req, out):
    key = req["model_id"].removeprefix("native/")
    root, checkpoint, vae = native_models.discover()[key]
    args = [str(native_setup.executable()), "render", "--models", str(root.resolve()), "-o", str(out)]
    params = req["params"]
    if "c_upscale_factor" in params:
        kind = req["type"]
        src = _media(req["refs"][kind + "s"][0], kind)
        weight = checkpoint.resolve().as_posix() + ":" + params["c_upscale_factor"]
        if vae:
            weight += ":vae=" + vae.resolve().as_posix()
        return args + ["-i", src, "--upscaler", weight]
    # @ 前缀在引擎里会读文件。只传我们自己创建的短期文本，避免用户输入变成路径。
    prompt = out.with_suffix(".txt")
    args.extend(["--checkpoint", str(checkpoint.resolve()), "--prompt", "@" + str(prompt),
                 "--size", "448x256" if key == "audio" else native_models.SIZES[params["aspect_ratio"]],
                 "--steps", str(params["steps"]), "--seed", str(params["seed"])])
    if key != "edit":
        args.extend(["--lora", "none"])
    if params.get("cfg") is not None and float(params["cfg"]) != 1.0:
        args.extend(["--cfg", f"{float(params['cfg']):g}"])
    return args + native_profiles.arguments(key, req, out.parent, native_models.SIZES, _media)


def _execute(args, folder, cancelled):
    log = folder / "render.log"
    env = {**os.environ, "TELA_OFFLINE": "1", "TELA_CACHE": str(config.DATA_DIR / "native_cache")}
    proc = procutil.spawn_detached(args, folder, log, env=env)
    start = time.monotonic()
    try:
        while proc.poll() is None:
            if cancelled():
                return
            if time.monotonic() - start > 7200:
                raise RuntimeError("独立推理超过两小时，已停止")
            time.sleep(0.3)
        if proc.returncode:
            with log.open("rb") as f:
                f.seek(max(0, log.stat().st_size - 1600))
                tail = f.read().decode("utf8", errors="replace").strip()
            raise RuntimeError(f"独立推理失败（{proc.returncode}）{tail[-500:]}")
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=10)


def _result(req, out, tid):
    kind = req["type"]
    if not out.is_file() or out.stat().st_size < 12:
        raise RuntimeError("独立引擎没有输出有效文件")
    if kind == "image":
        with Image.open(out) as image:
            image.verify()
    elif kind == "audio":
        with wave.open(str(out), "rb") as wav:
            if not wav.getnframes():
                raise RuntimeError("音频为空")
    else:
        with out.open("rb") as f:
            if f.read(12)[4:8] != b"ftyp":
                raise RuntimeError("独立引擎没有输出 MP4 视频")
    name = tid + out.suffix
    os.replace(out, config.OUTPUT_DIR / name)
    url = "/assets/output/" + name
    item = {"kind": kind, "url": url, "name": name, "class_type": "native", "node_id": ""}
    return {"images": [], "videos": [], "audios": [], "texts": [], "files": [],
            "provider": "native", "type": kind, "prompt": req["prompt"], "params": req["params"],
            "outputs": [url], "items": [item], kind + "s": [url], "workflow_json": ""}


def run(task_id, request, update, cancel_requested):
    def cancelled():
        return cancel_requested(task_id)

    remote = request["model_id"].startswith("native/remote/")
    while not remote and not _DEVICE.acquire(timeout=0.3):
        if cancelled():
            return
    try:
        if cancelled():
            return
        req = native_models.build(request["model_id"], request)
        config.OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
        update(task_id, status="running", started_at=time.time(), event="独立引擎开始推理")
        with tempfile.TemporaryDirectory(dir=config.OUTPUT_DIR.parent, prefix=".native-") as folder:
            ext = {"image": ".png", "video": ".mp4", "audio": ".wav"}[req["type"]]
            out = Path(folder).resolve() / ("render" + ext)
            if remote:
                native_remote.render(req, out, _media, cancelled)
            else:
                if req["prompt"]:
                    prefix = "Remove the masked object and reconstruct the background. " if req["model_id"] == "native/erase" else ""
                    out.with_suffix(".txt").write_text(prefix + req["prompt"], encoding="utf8")
                target = out.with_suffix(".mp4") if ext == ".wav" else out
                _execute(_command(req, target), out.parent, cancelled)
                if ext == ".wav" and not cancelled():
                    _execute(["ffmpeg", "-nostdin", "-v", "error", "-i", str(target),
                              "-map", "0:a:0", "-c:a", "pcm_s16le", str(out)], out.parent, cancelled)
            if cancelled():
                return
            result = _result(req, out, task_id)
            update(task_id, status="succeeded", result=result, finished_at=time.time())
    finally:
        if not remote:
            _DEVICE.release()
