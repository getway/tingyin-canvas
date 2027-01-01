"""独立引擎的本机安装与设置。"""
import os
import shutil
import tempfile
import uuid
from pathlib import Path

from fastapi import UploadFile, APIRouter, HTTPException, Request

from . import auth_guard, config, gen_catalog, native_models, native_profiles, native_remote, native_setup, workflow_builtin

router = APIRouter(prefix="/api/gen/native")


def _local(request):
    if not request.client or request.client.host not in ("127.0.0.1", "::1"):
        raise HTTPException(403, "请在运行服务的电脑上设置独立引擎")


@router.get("")
def status(request: Request):
    _local(request)
    remote = native_remote.settings()
    local = [(k, native_models.describe(k)["label"]) for k in native_models.discover()]
    peers = [(k, "远程 · " + native_models.describe(k)["label"][5:]) for k in remote.get("keys", [])]
    return {**native_setup.status(), "routes": native_profiles.routes(workflow_builtin.apps(), local + peers), "remote": remote.get("base", ""),
            "remoteModels": [label for _, label in peers],
            "models": [label for _, label in local]}


@router.post("")
def configure(request: Request, payload: dict):
    _local(request)
    try:
        if payload == {"action": "install", "accept": True}:
            native_setup.install()
        elif payload.get("action") == "connect" and str(payload.get("base") or "").strip():
            native_remote.configure(payload["base"], payload.get("token", ""), native_models.supported())
            gen_catalog.invalidate()
        elif payload == {"action": "disconnect"}:
            native_remote.configure("", "", [])
            gen_catalog.invalidate()
        elif set(payload) == {"enabled", "directories"}:
            native_setup.save(payload["enabled"], payload["directories"])
            gen_catalog.invalidate()
        else:
            raise ValueError("请检查安装或配置参数")
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    return status(request)


def _worker(request):
    if not auth_guard.enabled() or not auth_guard.check_api_key(request.headers.get("x-api-key", "")):
        raise HTTPException(403, "执行端需开启访问鉴权并提供 API Key")


@router.get("/capabilities")
def capabilities(request: Request):
    _worker(request)
    return {"protocol": native_remote.PROTOCOL, "keys": list(native_models.discover())}


@router.post("/input")
def upload(request: Request, file: UploadFile):
    _worker(request)
    ext = Path(file.filename or "").suffix.lower()
    name = uuid.uuid4().hex + ext
    if config.kind_of(name) not in ("image", "video", "audio"):
        raise HTTPException(400, "不支持的素材类型")
    config.INPUT_DIR.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=config.INPUT_DIR) as folder:
        temp = Path(folder) / name
        with temp.open("xb") as output:
            shutil.copyfileobj(file.file, output, 1024 * 1024)
        os.replace(temp, config.INPUT_DIR / name)
    return {"url": "/assets/input/" + name}
