# -*- coding: utf-8 -*-
"""长视频素材：内容判重上传 + 媒体身份解析（统一绑定命令的服务端两半）。

口径：
  * 上传流式落临时文件并**边写边算** SHA-256 与大小（不整读进内存，R8）；
  * 相同内容不同名 → 复用已有持久文件（同一文件名/URL，返回 reused=True），
    同名不同内容 → 新建，不覆盖旧文件；
  * 写盘临时文件 + os.replace 原子替换；只回收本次创建且未采用的临时文件；
  * 只认 assets/input|output 与 /api/view 解析出的本地媒体，越界/缺失/类型不符
    一律中文报错，不回退样机图；
  * 不同画布之间不复用节点 ID：这里只复用**内容文件**，节点关系由前端按画布建。
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from . import config, media

CHUNK = 1024 * 1024
_LOCK = threading.Lock()


class MediaError(Exception):
    """给路由转 400/404 的中文错误。"""


def _index_path() -> Path:
    return config.DATA_DIR / "longform" / "media_index.json"


def _load_index() -> dict:
    path = _index_path()
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
        return doc if isinstance(doc, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _save_index(doc: dict) -> None:
    path = _index_path()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f".media_index.{uuid.uuid4().hex[:6]}.tmp")
        tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=1), encoding="utf-8")
        os.replace(tmp, path)
    except OSError:
        pass


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as handle:
        while True:
            chunk = handle.read(CHUNK)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _safe_stem(name: str) -> str:
    stem = os.path.splitext(os.path.basename(str(name or "upload").replace("\\", "/")))[0]
    stem = re.sub(r"[^a-zA-Z0-9_\-\u4e00-\u9fa5]+", "_", stem).strip("_")[:32] or "upload"
    return stem


def _find_existing(digest: str, size: int) -> str:
    """按内容找 assets/input 里已有的持久文件（先查索引，再按同大小旧文件补扫）。"""
    index = _load_index()
    hit = index.get(digest)
    if isinstance(hit, dict):
        name = str(hit.get("filename") or "")
        if name and (config.INPUT_DIR / name).is_file():
            return name
        hit = None            # 索引里的文件已不在（被清理/换了数据根）：不当作已存在
    changed = False
    try:
        candidates = [p for p in config.INPUT_DIR.iterdir()
                      if p.is_file() and not p.name.startswith(".")
                      and p.stat().st_size == size]
    except OSError:
        candidates = []
    for p in candidates:
        if p.name in (hit or {}).get("filename", ""):
            continue
        try:
            if sha256_file(p) == digest:
                index[digest] = {"filename": p.name, "size": size, "name": p.name,
                                 "kind": config.kind_of(p.name), "ts": time.time()}
                changed = True
                hit = index[digest]
                break
        except OSError:
            continue
    if changed:
        _save_index(index)
    name = str((hit or {}).get("filename") or "")
    return name if name and (config.INPUT_DIR / name).is_file() else ""


def check_url(url: str, expect_kind: str = "") -> dict:
    """素材 URL → 可验证的媒体身份（不存在/越界/类型异常直接中文报错）。"""
    raw = str(url or "").strip()
    if not raw:
        raise MediaError("素材引用为空")
    if raw.startswith("node:"):
        # 画布节点引用由前端按当前节点最终素材解析后再送进来
        raise MediaError("node: 引用需先在画布解析成素材地址")
    path = media.resolve_local_media(raw)
    if not path:
        raise MediaError(f"素材不存在或不可读：{raw}")
    path = Path(path)
    if not path.is_file():
        raise MediaError(f"素材不存在或不可读：{raw}")
    name = path.name
    kind = config.kind_of(name)
    if kind not in ("image", "video", "audio"):
        raise MediaError(f"不支持的素材类型：{name}")
    if expect_kind and kind != expect_kind:
        raise MediaError(f"素材类型不匹配：期望 {expect_kind}，实际 {kind}（{name}）")
    try:
        size = path.stat().st_size
        digest = sha256_file(path)
    except OSError as exc:
        raise MediaError(f"素材不可读：{name}（{exc}）") from exc
    if size <= 0:
        raise MediaError(f"素材是空文件：{name}")
    return {"url": raw, "filename": name, "name": name, "kind": kind,
            "size": size, "sha256": digest}


def finalize_upload(tmp: Path, original: str, digest: str, size: int) -> dict:
    """把已算完哈希的临时文件落成持久素材（查重 → 复用或原子改名）。线程池里调。"""
    ext = os.path.splitext(str(original or ""))[1].lower()
    if not ext or ext not in config.MEDIA_EXTS:
        ext = ""
    kind = config.kind_of(f"x{ext}") if ext else "file"
    if kind not in ("image", "video", "audio"):
        try:
            tmp.unlink(missing_ok=True)
        finally:
            pass
        raise MediaError(f"不支持的媒体类型：{original}（只收图片 / 视频 / 音频）")
    with _LOCK:
        existing = _find_existing(digest, size)
        if existing:
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
            return {"url": media.output_url(existing, "input"), "filename": existing,
                    "name": original, "kind": config.kind_of(existing), "size": size,
                    "sha256": digest, "reused": True, "media_type": kind}
        final_name = f"{_safe_stem(original)}_{digest[:12]}{ext}"
        dest = config.INPUT_DIR / final_name
        if dest.exists():
            # 同名同内容（索引丢了但文件在）：直接复用，不覆盖
            if sha256_file(dest) == digest:
                tmp.unlink(missing_ok=True)
                return {"url": media.output_url(final_name, "input"), "filename": final_name,
                        "name": original, "kind": kind, "size": size, "sha256": digest,
                        "reused": True, "media_type": kind}
            final_name = f"{_safe_stem(original)}_{uuid.uuid4().hex[:8]}{ext}"
            dest = config.INPUT_DIR / final_name
        config.INPUT_DIR.mkdir(parents=True, exist_ok=True)
        os.replace(tmp, dest)
        index = _load_index()
        index[digest] = {"filename": final_name, "size": size, "name": original,
                         "kind": kind, "ts": time.time()}
        _save_index(index)
        return {"url": media.output_url(final_name, "input"), "filename": final_name,
                "name": original, "kind": kind, "size": size, "sha256": digest,
                "reused": False, "media_type": kind}


async def stream_to_temp(item, original: str) -> tuple[Path, str, int]:
    """上传流式写临时文件（边写边算 SHA-256）；超限/中断清掉半成品。"""
    config.INPUT_DIR.mkdir(parents=True, exist_ok=True)
    ext = os.path.splitext(str(original or ""))[1].lower()[:10] or ".bin"
    tmp = config.INPUT_DIR / f".lfpart_{uuid.uuid4().hex}{ext}"
    h = hashlib.sha256()
    size = 0
    try:
        with open(tmp, "wb") as handle:
            while True:
                chunk = await item.read(CHUNK)
                if not chunk:
                    break
                size += len(chunk)
                if size > config.UPLOAD_MAX_BYTES:
                    raise MediaError(f"{original or '文件'} 超过上传大小限制")
                h.update(chunk)
                handle.write(chunk)
        if size <= 0:
            raise MediaError("上传内容为空")
        return tmp, h.hexdigest(), size
    except BaseException:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise
