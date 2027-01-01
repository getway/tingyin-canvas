# -*- coding: utf-8 -*-
"""把更新包取回本地并核对：下载、边下边算 sha256、落盘、留一份可核对的文件。

为什么这件事放在后端而不是前端
------------------------------
1. 前端下载拿不到「先写临时文件、校验通过再改名」的机会：`<a download>` 是浏览器
   自己管路径，下到哪儿、有没有下全，页面都不知道。
2. 校验必须是**同一份字节算出来的**。前端要 `fetch` 全量进内存再算哈希，几十 MB
   的包在低配机上是几百 MB 的峰值；后端流式过一遍就够了。
3. 网盘兜底那条路也走这里：用户在浏览器里从网盘下完，可以把文件路径交给
   `verify_file()` 核对 sha256 —— 两个来源拿到的必须是同一份。

四条边界
--------
1. **只下 `http(s)`**（清单里的地址本来就是外部数据），只认清单给的 `direct` 地址；
2. **只写 `<数据目录>/updates/`**，文件名取 basename 并做字符白名单，杜绝 `../`；
3. **先 `.part` 后 `os.replace`**（R2）：中断/校验失败不会留下一个看起来能装的包；
4. **一次只跑一个**：安装包是整包替换，两个同时下没有意义，还会互相盖 `.part`。

线程模型：`start()` 起一个普通线程写盘（R7：`async def` 里不做同步文件读写），
`status()` 只读共享状态。
"""
from __future__ import annotations

import hashlib
import os
import re
import threading
import time
from pathlib import Path
from typing import Optional

import httpx

from . import config, proxy_env, update_manifest

# 单包上限：NSIS 整包当前 ~50 MB，给到 2 GiB 足够覆盖以后的离线整合包，
# 又不至于让一个写错的清单把磁盘灌满。
MAX_BYTES = 2 * 1024 * 1024 * 1024
_CHUNK = 256 * 1024

# 文件名白名单：清单里的名字会直接落到磁盘上，`..\\..\\x.exe` 这种必须挡在门外。
_NAME_OK = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 ._()+-]{0,120}$")

_LOCK = threading.Lock()
_STATE: dict = {"state": "idle"}
_CANCEL = threading.Event()


def target_dir() -> Path:
    """包落在这里：数据目录下的 `updates/`，随数据根一起搬，不进安装目录。"""
    path = Path(config.DATA_DIR) / "updates"
    path.mkdir(parents=True, exist_ok=True)
    return path


def _safe_name(name: str) -> str:
    """清单里的文件名 → 可落盘的名字。

    **带路径一律拒绝**，不做「取 basename 接着用」：清单是我们自己发的，
    出现 `../x.exe` 说明这份清单本身坏了，静默改名会让坏清单看起来一切正常。
    """
    raw = str(name or "").strip()
    base = Path(raw).name
    if not raw or raw != base or not _NAME_OK.match(base) or base.startswith("."):
        raise ValueError(f"清单里的文件名不能落到本地：{name!r}")
    return base


def status() -> dict:
    """当前任务状态。`state`：idle / running / done / error / cancelled。"""
    with _LOCK:
        return dict(_STATE)


def _set(**kwargs) -> None:
    with _LOCK:
        _STATE.update(kwargs)


def _sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for block in iter(lambda: fh.read(_CHUNK), b""):
            digest.update(block)
    return digest.hexdigest()


def cancel() -> dict:
    """请求中止。下载线程在下一个分块处看到标记就收尾并删掉 `.part`。"""
    _CANCEL.set()
    with _LOCK:
        if _STATE.get("state") == "running":
            _STATE["message"] = "正在中止…"
    return status()


def verify_file(raw_path: str, expected: str = "") -> dict:
    """核对一个已经存在的包（网盘下回来的那份）与清单里的 sha256 是否一致。"""
    path = Path(str(raw_path or "")).expanduser()
    if not path.is_file():
        return {"ok": False, "message": f"找不到文件：{path}"}
    size = path.stat().st_size
    if size > MAX_BYTES:
        # 核对是「把整个文件读一遍」，不能让一个手滑选中的视频把请求挂在那里。
        return {"ok": False, "message": "文件太大，不像是安装包"}
    want = update_manifest.sha256(expected)
    got = _sha256_of(path)
    if not want:
        # 清单没给校验值：只报算出来的值，让用户自己贴给发布者核对，不假装通过。
        return {"ok": True, "verified": False, "sha256": got, "size": size,
                "path": str(path), "message": "清单里没有 sha256，只算出本文件的校验值"}
    same = got == want
    return {"ok": same, "verified": same, "sha256": got, "expected": want,
            "size": size, "path": str(path),
            "message": "校验通过，与清单一致" if same else "校验不通过，这份包和清单不是同一份"}


def _download(url: str, dest: Path, expected_sha: str, expected_size: int) -> dict:
    """真正干活：流式写 `.part`，边写边算哈希，校验通过才改名。"""
    part = dest.with_suffix(dest.suffix + ".part")
    digest = hashlib.sha256()
    downloaded = 0
    started = time.time()
    try:
        with httpx.Client(timeout=httpx.Timeout(20.0, read=60.0), follow_redirects=True,
                          **proxy_env.httpx_kwargs(url)) as client:
            with client.stream("GET", url, headers={"User-Agent": "tingyin-update"}) as response:
                if response.status_code >= 400:
                    raise RuntimeError(f"下载地址返回 HTTP {response.status_code}")
                total = int(response.headers.get("Content-Length") or 0)
                if total > MAX_BYTES:
                    raise RuntimeError(f"包太大（{total / 1048576:.0f} MB），拒绝下载")
                _set(state="running", total=total or expected_size or 0,
                     downloaded=0, message="正在下载…", path="", name=dest.name)
                with part.open("wb") as fh:
                    for chunk in response.iter_bytes(_CHUNK):
                        if _CANCEL.is_set():
                            raise _Cancelled()
                        if not chunk:
                            continue
                        downloaded += len(chunk)
                        if downloaded > MAX_BYTES:
                            raise RuntimeError("包超过大小上限，已中止")
                        digest.update(chunk)
                        fh.write(chunk)
                        _set(downloaded=downloaded,
                             speed=downloaded / max(time.time() - started, 1e-6))
        got = digest.hexdigest()
        _set(state="running", message="正在核对 sha256…", downloaded=downloaded)
        if expected_size and downloaded != expected_size:
            raise RuntimeError(f"大小不符（清单 {expected_size}，实际 {downloaded}）")
        if expected_sha and got != expected_sha:
            raise RuntimeError(f"sha256 不符（清单 {expected_sha[:12]}…，实际 {got[:12]}…）")
        os.replace(part, dest)          # R2：校验过了才让它出现在最终文件名上
        return {"ok": True, "path": str(dest), "name": dest.name,
                "size": downloaded, "sha256": got, "verified": bool(expected_sha)}
    finally:
        if part.exists():
            try:
                part.unlink()
            except OSError:
                pass


class _Cancelled(Exception):
    """内部信号：用户点了中止。"""


def _run(url: str, dest: Path, sha: str, size: int) -> None:
    try:
        result = _download(url, dest, sha, size)
        _set(state="done", message="下载完成，校验通过" if result["verified"] else "下载完成（清单没有校验值）",
             **{k: result[k] for k in ("path", "name", "size", "sha256", "verified")})
    except _Cancelled:
        _set(state="cancelled", message="已中止，没有留下半份包")
    except Exception as exc:                      # noqa: BLE001 - 失败原因要原样给用户看
        _set(state="error", message=str(exc) or type(exc).__name__)
    finally:
        _CANCEL.clear()


def start(entry: dict) -> dict:
    """开始下载 `entry = {name, size, sha256, url}`；已有任务在跑时直接报错。

    校验放在改状态**之前**：参数不合法时不能让状态停在 `running`，
    那会把后面每一次下载都挡在「已经有一个在下了」。
    """
    url = str(entry.get("url") or "").strip()
    if not url.lower().startswith(("http://", "https://")):
        raise ValueError("下载地址必须是 http/https")
    name = _safe_name(entry.get("name") or url.rsplit("/", 1)[-1])
    dest = target_dir() / name

    with _LOCK:
        if _STATE.get("state") == "running":
            raise RuntimeError("已经有一个更新包在下载，等它结束或先中止")
        _STATE.clear()
        _STATE.update(state="running", downloaded=0, total=0, message="准备下载…")
    _CANCEL.clear()
    threading.Thread(target=_run, args=(url, dest, update_manifest.sha256(entry.get("sha256")),
                                        int(entry.get("size") or 0)),
                     name="update-download", daemon=True).start()
    return status()


def local_package(entry: dict) -> Optional[dict]:
    """本地是否已经有一份「与清单对得上」的包。有就返回它，省一次下载。"""
    try:
        dest = target_dir() / _safe_name(entry.get("name") or "")
    except ValueError:
        return None
    if not dest.is_file():
        return None
    want = update_manifest.sha256(entry.get("sha256"))
    if not want:
        return {"path": str(dest), "name": dest.name, "size": dest.stat().st_size,
                "sha256": "", "verified": False}
    digest = _sha256_of(dest)
    if digest != want:
        return None
    return {"path": str(dest), "name": dest.name, "size": dest.stat().st_size,
            "sha256": digest, "verified": True}
