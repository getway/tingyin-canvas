"""独立推理的版本、安装和本地目录。禁止从 HTTP 参数指定程序或下载地址。"""
from __future__ import annotations

import hashlib
import json
import os
import platform
import shutil
import sys
import tempfile
import threading
import zipfile
from pathlib import Path

import httpx

from . import config, procutil, sysenv

VERSION = "v0.5.23"
RELEASE = "https://github.com/sfumato-ai/tela/releases/download/" + VERSION
DIGESTS = {
    "cu134": "7b345092fd3275c417b1a3fb90b2b7b94cc9ca97d015395399b573aedf60bc0a",
    "cu128": "d80e745293950080f81729f4c6e7c6f33046633016e08e7a13fc7e7b428cfce2",
}
_LOCK = threading.Lock()
_STATE = {"busy": False, "message": ""}


def settings_path():
    return config.DATA_DIR / "native_engine.json"


def settings():
    try:
        data = json.loads(settings_path().read_text(encoding="utf8"))
        return data if isinstance(data, dict) else {}
    except (ValueError, OSError):
        return {}


def save(enabled, directories):
    if type(enabled) is not bool or not isinstance(directories, str) or len(directories) > 4096:
        raise ValueError("请确认开关与模型目录")
    paths = sysenv.split_paths(directories)
    for path in paths:
        if not path.is_absolute() or str(path).startswith(("//", "\\\\")) or not path.is_dir():
            raise ValueError("请填写本机已存在的模型根目录，每行一个")
    data = {"enabled": enabled, "directories": [str(p) for p in paths]}
    dest = settings_path()
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=dest.parent, delete=False, mode="w", encoding="utf8") as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(f.name, dest)


def target():
    return config.DATA_DIR / "runtime" / VERSION


def executable():
    explicit = config.env("NATIVE_BIN")
    if explicit:
        path = Path(explicit)
        return path if path.is_absolute() and path.is_file() else None
    path = target() / "bin" / ("tela.exe" if sys.platform == "win32" else "tela")
    return path if path.is_file() else None


def roots():
    data = settings()
    paths = sysenv.split_paths(config.env("NATIVE_MODELS"))
    paths.extend(Path(p) for p in data.get("directories", []))
    paths.append(config.HOME_ROOT / "models")
    paths.extend(config.comfy_model_dirs())
    return list(dict.fromkeys(p for p in paths if p.is_dir()))


def enabled():
    return settings().get("enabled", bool(config.env("NATIVE_BIN")))


def gpu():
    if not shutil.which("nvidia-smi"):
        return "", ""
    try:
        info = procutil.run_text(["nvidia-smi", "--query-gpu=name,memory.total,driver_version",
                                  "--format=csv,noheader"], timeout=5).splitlines()[0]
        major = int(info.split(",")[-1].split(".")[0])
        return info, "cu134" if major >= 580 else ("cu128" if major >= 570 else "")
    except (IndexError, ValueError, OSError):
        return "", ""


def status():
    data = settings()
    info, cuda = gpu()
    return {**_STATE, "enabled": enabled(), "installed": bool(executable()),
            "directories": data.get("directories", []), "gpu": info,
            "version": VERSION if not config.env("NATIVE_BIN") else "手动配置",
            "installable": bool(cuda and platform.machine().lower() in ("amd64", "x86_64")
                                and sys.platform == "win32" and not config.env("NATIVE_BIN"))}


def _download(dest, cuda):
    url = f"{RELEASE}/tela-windows-x86_64-{cuda}.zip"
    digest = hashlib.sha256()
    with httpx.stream("GET", url, follow_redirects=True, timeout=120) as response:
        response.raise_for_status()
        with dest.open("xb") as out:
            for block in response.iter_bytes(1024 * 1024):
                digest.update(block)
                out.write(block)
                if out.tell() > 700 * 1024 * 1024:
                    raise ValueError("安装包大小异常")
                _STATE["message"] = f"已下载 {out.tell() // 1048576} MB"
    if digest.hexdigest() != DIGESTS[cuda]:
        raise ValueError("安装包校验失败，未安装")


def _install(cuda):
    try:
        dest = target()
        dest.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=dest.parent) as folder:
            package = Path(folder) / "release.zip"
            stage = Path(folder) / "stage"
            _download(package, cuda)
            _STATE["message"] = "正在解压"
            with zipfile.ZipFile(package) as archive:
                archive.extractall(stage)
            root = next(stage.rglob("bin/tela.exe")).parent.parent
            if dest.exists():
                raise ValueError("安装目录已存在，请检查目录")
            os.replace(root, dest)
        _STATE["message"] = "安装完成，请启用并保存"
    except ValueError as exc:
        _STATE["message"] = str(exc)
    except Exception as exc:
        _STATE["message"] = f"安装失败（{type(exc).__name__}），请检查网络、磁盘空间后重试"
    finally:
        _STATE["busy"] = False


def install():
    with _LOCK:
        if _STATE["busy"] or executable():
            return
        if not status()["installable"]:
            raise ValueError("自动安装需要 Windows x64 和兼容的显卡驱动")
        _STATE.update(busy=True, message="正在连接下载服务")
        threading.Thread(target=_install, args=(gpu()[1],), daemon=True).start()
