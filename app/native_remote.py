"""同版执行端。模型 ID 绑定已登记的地址，网络请求不接受画布提供的主机或下载链接。"""
import hashlib
import json
import os
import re
import tempfile
import threading
import time
from pathlib import Path
from urllib.parse import urlsplit

import httpx

from . import config, secrets_store

_LOCK = threading.RLock()
PROTOCOL = "native-worker/1"


def path():
    return config.DATA_DIR / "native_remote.json"


def settings():
    with _LOCK:
        try:
            return json.loads(path().read_text("utf8"))
        except (OSError, ValueError):
            return {}


def address(value):
    base = str(value).strip().rstrip("/")
    url = urlsplit(base)
    local = url.hostname in ("localhost", "127.0.0.1", "::1")
    if (not url.hostname or url.username is not None or url.query or url.fragment
            or "\\" in base or any(c.isspace() for c in base)
            or url.scheme != "https" and not (local and url.scheme == "http")):
        raise ValueError("请填写 HTTPS 服务根地址，不能带账号、查询参数或片段")
    return base


def _client(base, token):
    if not isinstance(token, str) or not token or not token.isascii() or not token.isprintable():
        raise ValueError("请填写执行端 API Key")
    return httpx.Client(base_url=address(base) + "/", headers={"X-API-Key": token},
                        trust_env=False, follow_redirects=False, timeout=60)


def _json(response):
    if response.status_code != 200:
        raise ValueError(f"执行端返回 HTTP {response.status_code}，请检查服务地址、密钥与模型")
    data = response.json()
    if not isinstance(data, dict):
        raise ValueError("执行端响应格式不正确")
    return data


def configure(base, token, supported):
    with _LOCK:
        old = settings()
        data = {}
        if base:
            base = address(base)
            if not token and base == old.get("base"):
                token = secrets_store.read(old["ref"])
            try:
                with _client(base, token) as client:
                    info = _json(client.get("api/gen/native/capabilities", timeout=12))
            except httpx.HTTPError:
                raise ValueError("无法连接独立执行端，请检查网络和证书") from None
            keys = info.get("keys")
            if info.get("protocol") != PROTOCOL or not isinstance(keys, list):
                raise ValueError("请使用同版独立推理服务地址")
            available = sorted(k for k in supported if k in keys)
            if not available:
                raise ValueError("执行端没有可用的兼容模型")
            uid = hashlib.sha256(base.encode()).hexdigest()[:20]
            ref = "native_" + uid
            secrets_store.save(ref, token)
            data = dict(base=base, ref=ref, prefix="remote/" + uid + "/", keys=available)
        path().parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile("w", dir=path().parent, delete=False) as f:
            json.dump(data, f)
        os.replace(f.name, path())
        if old.get("ref") and data.get("ref") != old["ref"]:
            secrets_store.remove(old["ref"])


def resolve(key, cfg):
    prefix = cfg.get("prefix")
    if not prefix or not key.startswith(prefix) or key[len(prefix):] not in cfg["keys"]:
        raise ValueError("远程执行端或模型已变更，请重新选择")
    return key[len(prefix):]


def _upload(client, refs, media, cancelled):
    result = {}
    for group, urls in refs.items():
        result[group] = []
        for url in urls:
            if cancelled():
                return {}
            source = Path(media(url, group[:-1]))
            with source.open("rb") as f:
                files = {"file": ("input" + source.suffix, f)}
                data = _json(client.post("api/gen/native/input", files=files, timeout=600))
            result[group].append(data["url"])
    return result


def _poll(client, tid, out, cancelled):
    if not re.fullmatch("task_[a-f0-9]{32}", tid):
        raise ValueError("执行端任务编号无效")
    route = "api/gen/tasks/" + tid
    deadline = time.monotonic() + 7200
    while True:
        if cancelled() or time.monotonic() > deadline:
            client.post(route + "/cancel")
            if cancelled():
                return
            raise RuntimeError("远程推理超时")
        job = _json(client.get(route))
        if job["status"] == "succeeded":
            break
        if job["status"] in ("failed", "cancelled", "canceled", "error"):
            raise RuntimeError("远程任务未完成，请在执行端检查任务 " + tid)
        time.sleep(1)
    with client.stream("GET", "assets/output/" + tid + out.suffix) as response:
        response.raise_for_status()
        with out.open("xb") as f:
            for block in response.iter_bytes(1024 * 1024):
                if cancelled():
                    return
                f.write(block)


def render(req, out, media, cancelled):
    with _LOCK:
        cfg = settings()
        key = resolve(req["model_id"].removeprefix("native/"), cfg)
        token = secrets_store.read(cfg["ref"])
    try:
        with _client(cfg["base"], token) as client:
            refs = _upload(client, req["refs"], media, cancelled)
            if cancelled():
                return
            payload = dict(model_id="native/" + key, refs=refs, ref_convert=False,
                           prompt=req["prompt"], params=req["params"])
            job = _json(client.post("api/gen/tasks", json=payload))
            _poll(client, job["task_id"], out, cancelled)
    except httpx.HTTPError:
        raise RuntimeError("远程传输失败，重试前请检查执行端任务记录") from None
