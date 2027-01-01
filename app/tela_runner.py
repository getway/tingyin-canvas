# -*- coding: utf-8 -*-
"""Tela Studio 任务执行器：上传素材 → 提交 Tela 工作台 → 轮询 → 产物回传。

与 `native_runner`（直调 tela.exe CLI）共用 `tela_lock.LOCK`（同卡串行）。只做
HTTP 翻译与轮询：参数编译、队列、模型管理都在 Tela Studio 那边；产物落到
`assets/output/<task_id>.<ext>`，任务记录结构与 native 通道一致。
"""
from __future__ import annotations

import os
import tempfile
import time
from pathlib import Path
from urllib.parse import quote, urlsplit

import httpx
from PIL import Image

from . import config, media, tela_studio
from .tela_lock import LOCK

POLL_SECONDS = 1.0
DEADLINE = 7200
_LOOPBACK = ("127.0.0.1", "localhost", "::1")


def _checked_base() -> str:
    raw = tela_studio.base()
    try:
        parts = urlsplit(raw)
        host, scheme = parts.hostname or "", parts.scheme.lower()
    except ValueError:
        host, scheme = "", ""
    if scheme not in ("http", "https") or host not in _LOOPBACK:
        raise RuntimeError(
            "Tela Studio 地址只允许本机回环（127.0.0.1 / localhost）：它的 HTTP 接口没有鉴权，"
            "跨机请改用它的 MCP 接口。请在 data/tela_studio.json 的 base 里改回回环地址")
    return raw


def _detail(resp) -> str:
    try:
        data = resp.json()
    except ValueError:
        return resp.text[:200]
    detail = data.get("detail") if isinstance(data, dict) else None
    if isinstance(detail, str):
        return detail
    if isinstance(detail, list) and detail and isinstance(detail[0], dict):
        return str(detail[0].get("msg") or "")
    return str(data)[:200]


def _json_or_raise(resp, label: str) -> dict:
    if resp.status_code >= 400:
        detail = _detail(resp).strip()
        raise RuntimeError(label + ("：" + detail if detail else f"（HTTP {resp.status_code}）"))
    try:
        data = resp.json()
    except ValueError as exc:
        raise RuntimeError(label + "：返回的不是 JSON") from exc
    if not isinstance(data, dict):
        raise RuntimeError(label + "：返回结构异常")
    return data


def _call(method: str, url: str, label: str, timeout: float = 15, **kw) -> dict:
    try:
        resp = httpx.request(method, url, timeout=timeout, **kw)
    except httpx.HTTPError as exc:
        raise RuntimeError(
            label + "：连不上 Tela Studio（" + tela_studio.base() + "）。请先双击"
            "「启动Tela创作中台.bat」并保持控制台常开，再确认 data/tela_studio.json 的 base 与它一致") from exc
    return _json_or_raise(resp, label)


def _local_file(url: str, kind: str) -> Path:
    path = media.resolve_ref(url)
    roots = [config.INPUT_DIR, config.OUTPUT_DIR, *config.LEGACY_ASSET_ROOTS]
    if (not path or not path.is_file() or config.kind_of(path.name) != kind
            or not any(path.resolve().is_relative_to(root.resolve()) for root in roots)):
        raise ValueError("请先把素材上传到本地画布，或检查素材类型")
    return path.resolve()


def _upload(cur: str, path: Path) -> str:
    with path.open("rb") as fh:
        data = _call("POST", cur + "/api/upload", "上传参考素材失败", timeout=120,
                     files={"file": (path.name, fh, "application/octet-stream")})
    uploaded = str(data.get("path") or "").strip()
    if not uploaded:
        raise RuntimeError("上传参考素材后 Tela Studio 没有返回路径")
    return uploaded


def _upload_refs(cur: str, refs: dict) -> dict:
    out: dict[str, list[str]] = {"images": [], "videos": [], "audios": []}
    for bucket in ("images", "videos", "audios"):
        for url in refs.get(bucket) or []:
            out[bucket].append(_upload(cur, _local_file(url, bucket[:-1])))
    return out


def _video_body(request: dict, refs: dict):
    p, prompt = request["params"], request.get("prompt") or ""
    images = refs.get("images") or []
    videos = refs.get("videos") or []
    audios = refs.get("audios") or []
    mode = str(p["submode"] or "standard").strip().lower()
    # Tela 的 standard 只读 ref_image（单图），ref_items 会被整段丢掉 —— 画布把上游
    # 参考图都放在 refs 里，若照抄 standard，模型收到的就是纯文生视频（人物全换）。
    # 单图 → standard + ref_image；多图 / 视频 / 音频 → 自动升级多参合拍。
    if mode == "standard" and (len(images) > 1 or videos or audios):
        mode = "multiref"
    body = {"prompt": prompt, "video_submode": mode, "aspect": p["aspect_ratio"],
            "mp": str(p["megapixels"]), "seconds": float(p["seconds"]), "steps": int(p["steps"]),
            "cfg": float(p["cfg"]), "seed": int(p["seed"]), "audio_mode": "generate"}
    if mode == "fl2va":
        body["first_frame"] = images[0]
        body["last_frame"] = images[1] if len(images) > 1 else ""
    elif mode == "standard":
        body["ref_image"] = images[0] if images else ""
        body["ref_items"] = []
    else:
        body["ref_items"] = images + videos + audios
    return "/api/generate/video", body


def _swap_body(request: dict, refs: dict):
    p = request["params"]
    return "/api/generate/swap", {
        "guide_video": refs["videos"][0], "role_image": refs["images"][0],
        "extra_ref_images": refs["images"][1:], "custom_prompt": request.get("prompt") or "",
        "swap_engine": p["swap_engine"], "aspect": p["aspect_ratio"], "mp": str(p["megapixels"]),
        "duration_mode": p["duration_mode"], "seed": int(p["seed"]),
    }


def _image_body(request: dict, refs: dict):
    p = request["params"]
    return "/api/generate/image", {
        "prompt": request.get("prompt") or "", "image_submode": "standard",
        "aspect": p["aspect_ratio"], "megapixels": str(p["megapixels"]),
        "steps": int(p["steps"]), "cfg": float(p["cfg"]), "seed": int(p["seed"]),
        "ref_images": refs["images"],
    }


def _upscale_body(request: dict, refs: dict):
    p = request["params"]
    kind = str(request.get("model_key") or "").removeprefix("upscale-")
    source = (refs["videos"] if kind == "video" else refs["images"])[0]
    return "/api/generate/upscale", {
        "input_path": source, "upscaler": p["upscaler"],
        "scale": float(p["scale"]), "seed": int(p["seed"]),
    }


_BODIES = {"video": _video_body, "swap": _swap_body, "image": _image_body}


def _compose(cur: str, request: dict):
    refs = _upload_refs(cur, request.get("refs") or {})
    maker = _BODIES.get(str(request.get("model_key") or "")) or _upscale_body
    return maker(request, refs)


def _cancel_remote(cur: str, tela_id: str) -> None:
    try:
        httpx.delete(cur + "/api/queue/" + quote(tela_id, safe=""), timeout=5)
    except httpx.HTTPError:
        pass


def _poll_once(cur: str, tela_id: str) -> dict:
    data = _call("GET", cur + "/api/history/" + quote(tela_id, safe=""),
                 "查询 Tela Studio 任务失败", timeout=10)
    item = data.get("task")
    if not isinstance(item, dict):
        raise RuntimeError("Tela Studio 任务记录不完整")
    return item


def _download(cur: str, item: dict, folder: Path) -> Path:
    # Studio 的 output_rel 只有文件名（丢了 videos/ 子目录），result_url 才带真实子路径
    url = str(item.get("result_url") or "")
    rel = url[len("/outputs/"):] if url.startswith("/outputs/") else ""
    if not rel:
        rel = str(item.get("output_rel") or "").strip()
    if not rel:
        raise RuntimeError("Tela Studio 任务完成但没有返回产物地址")
    suffix = Path(rel).suffix or ".mp4"
    dest = folder / ("render" + suffix)
    try:
        with httpx.stream("GET", cur + "/outputs/" + quote(rel, safe="/"),
                          timeout=120, follow_redirects=True) as resp:
            if resp.status_code >= 400:
                raise RuntimeError(f"下载 Tela Studio 产物失败（HTTP {resp.status_code}）")
            with dest.open("wb") as fh:
                for chunk in resp.iter_bytes(1 << 20):
                    fh.write(chunk)
    except httpx.HTTPError as exc:
        raise RuntimeError("下载 Tela Studio 产物失败：连接中断") from exc
    return dest


def _submit(cur: str, endpoint: str, body: dict) -> str:
    data = _call("POST", cur + endpoint, "Tela Studio 拒绝了这个任务", timeout=60, json=body)
    tasks = data.get("tasks") if isinstance(data.get("tasks"), list) else []
    tela_id = str(tasks[0].get("id") or "") if tasks and isinstance(tasks[0], dict) else ""
    if not tela_id:
        raise RuntimeError("Tela Studio 接受了任务但没有返回任务号")
    return tela_id


def _execute(task_id: str, request: dict, update, cancelled, folder: Path) -> Path | None:
    cur = _checked_base()
    _call("GET", cur + "/api/status", "Tela Studio 不可用", timeout=12)
    endpoint, body = _compose(cur, request)
    tela_id = _submit(cur, endpoint, body)
    started = time.time()
    update(task_id, event=f"Tela Studio 已受理（{tela_id}）")
    last_note = ""
    while time.time() - started < DEADLINE:
        if cancelled():
            _cancel_remote(cur, tela_id)
            return None
        item = _poll_once(cur, tela_id)
        status = str(item.get("status") or "").lower()
        if status == "done":
            return _download(cur, item, folder)
        if status in ("failed", "canceled"):
            reason = str(item.get("error") or "").strip() or (
                "任务被取消" if status == "canceled" else "未返回原因")
            raise RuntimeError("Tela Studio 生成失败：" + reason)
        note = str(item.get("progress_text") or "").strip()
        if note and note != last_note:
            last_note = note
            update(task_id, progress={"remote": "tela-studio", "text": note,
                                       "elapsed": int(time.time() - started)})
        time.sleep(POLL_SECONDS)
    raise RuntimeError("Tela Studio 生成超时（超过 2 小时）")


def _result(request: dict, out: Path, task_id: str) -> dict:
    kind = str(request.get("type") or "image")
    if not out.is_file() or out.stat().st_size < 12:
        raise RuntimeError("Tela Studio 没有输出有效文件")
    if kind == "image":
        try:
            with Image.open(out) as image:
                image.verify()
        except Exception as exc:  # noqa: BLE001 - Pillow 的报错类型不止一种
            raise RuntimeError("Tela Studio 没有输出有效图片") from exc
    else:
        with out.open("rb") as fh:
            if fh.read(12)[4:8] != b"ftyp":
                raise RuntimeError("Tela Studio 没有输出 MP4 视频")
    config.OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    name = task_id + out.suffix
    os.replace(out, config.OUTPUT_DIR / name)
    url = "/assets/output/" + name
    item = {"kind": kind, "url": url, "name": name, "class_type": "tela-studio", "node_id": ""}
    return {"images": [], "videos": [], "audios": [], "texts": [], "files": [],
            "provider": "tela-studio", "type": kind, "prompt": request.get("prompt") or "",
            "params": request.get("params") or {}, "outputs": [url], "items": [item],
            kind + "s": [url], "workflow_json": ""}


def run(task_id: str, request: dict, update, cancel_requested) -> None:
    def cancelled() -> bool:
        return bool(cancel_requested(task_id))

    while not LOCK.acquire(timeout=0.3):
        if cancelled():
            return
    try:
        if cancelled():
            return
        config.OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
        update(task_id, status="running", started_at=time.time(), event="Tela Studio 开始处理")
        with tempfile.TemporaryDirectory(dir=config.OUTPUT_DIR, prefix=".tela-") as folder:
            out = _execute(task_id, request, update, cancelled, Path(folder))
            if out is None:
                return
            result = _result(request, out, task_id)
            update(task_id, status="succeeded", result=result, finished_at=time.time())
    finally:
        LOCK.release()
