# -*- coding: utf-8 -*-
"""ffmpeg / ffprobe 自动安装：缺了就把静态构建下载到数据根，装完即用。

定位优先级在 ``app/procutil.py``（单一入口，所有调用方都走它）：
  显式环境变量 → 随包集成目录 ``tools/ffmpeg/bin`` → 本模块自动安装目录
  ``<DATA_DIR>/tools/ffmpeg/bin`` → 系统常见安装位（WinGet / Scoop / Program Files）
  → PATH → imageio-ffmpeg 兜底。

本模块只负责「一个都找不到时怎么装」：
  * 只用标准库（urllib + zipfile + tarfile），不新增第三方依赖（R5）；
  * 运行期二进制落数据根（R1），temp + os.replace 原子换入（R2），流式下载（R8）；
  * 下载源：``SIMPLE_FFMPEG_URL`` 可指定一个或多个（空格/分号分隔）；
    默认 Windows 用 gyan.dev essentials，其次 BtbN GPL 构建；Linux 用 BtbN 构建；
  * 关闭自动安装：``SIMPLE_FFMPEG_AUTOINSTALL=0``；
  * 触发：服务启动（``serve.py``）后台跑一次；``python run.py --install-ffmpeg``
    或 ``POST /api/media/ffmpeg/install`` 可手动触发；失败后下次 ensure 过冷却期重试。
"""
from __future__ import annotations

import json
import os
import re
import shutil
import sys
import tarfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
from pathlib import Path

from . import config, diag, procutil, sysenv

_NAMES = ("ffmpeg", "ffprobe")
_CHUNK = 64 * 1024
_MAX_DOWNLOAD = 1024 * 1024 * 1024          # 1 GB 上限：正常几十 MB，异常包直接拒绝
_MIN_SIZE = {"ffmpeg": 1024 * 1024, "ffprobe": 512 * 1024}
_RETRY_AFTER = 60.0                          # 失败后冷却，避免每次请求都重打下载源
_VERIFY_TIMEOUT = 20.0                       # `-version` 子进程超时

# 默认下载源（静态构建，zip / tar.xz 都带 ffmpeg 与 ffprobe）
_WIN_URLS = (
    "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip",
    "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/"
    "ffmpeg-master-latest-win64-gpl.zip",
)
_LINUX_URLS = (
    "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/"
    "ffmpeg-master-latest-linux64-gpl.tar.xz",
)

_lock = threading.Lock()
_thread: threading.Thread | None = None
_state: dict = {
    "installing": False,
    "phase": "idle",
    "progress": 0,
    "downloaded": 0,
    "total": 0,
    "error": "",
    "url": "",
    "attempted_at": 0.0,
    "updated_at": 0.0,
}


# ---------------------------------------------------------------------------
# 目录与环境
# ---------------------------------------------------------------------------
def _tool_name(name: str) -> str:
    """按平台给可执行文件名补后缀（Windows 是 .exe）。"""
    return name + ".exe" if sysenv.IS_WINDOWS else name


def install_dir() -> Path:
    """自动安装的落点：``<DATA_DIR>/tools/ffmpeg``（R1：运行期二进制不进版本库）。"""
    return Path(config.DATA_DIR) / "tools" / "ffmpeg"


def bin_dir() -> Path:
    return install_dir() / "bin"


def auto_enabled() -> bool:
    """默认开；``SIMPLE_FFMPEG_AUTOINSTALL=0/false/off/no`` 关闭自动下载。"""
    value = (os.environ.get("SIMPLE_FFMPEG_AUTOINSTALL") or "1").strip().lower()
    return value not in ("0", "false", "off", "no")


def sources() -> list[str]:
    """下载源列表：环境变量优先，否则按平台默认。"""
    raw = (os.environ.get("SIMPLE_FFMPEG_URL") or "").strip()
    if raw:
        return [item for item in re.split(r"[\s;]+", raw) if item]
    if sysenv.IS_WINDOWS:
        return list(_WIN_URLS)
    if sysenv.IS_LINUX:
        return list(_LINUX_URLS)
    return []


def _source_of(path: str | None) -> str:
    """这个可执行文件从哪来的：auto / bundled / env / imageio / system。"""
    if not path:
        return ""
    target = os.path.normcase(os.path.abspath(str(path)))
    roots = (
        ("auto", str(bin_dir())),
        ("bundled", str(Path(__file__).resolve().parent.parent / "tools")),
    )
    for label, root in roots:
        base = os.path.normcase(os.path.abspath(root))
        if target == base or target.startswith(base + os.sep):
            return label
    if os.environ.get("SIMPLE_FFMPEG") or os.environ.get("SIMPLE_FFPROBE") \
            or os.environ.get("SIMPLE_FFMPEG_DIR"):
        if "imageio_ffmpeg" not in target:
            return "env"
    if "imageio_ffmpeg" in target:
        return "imageio"
    return "system"


def _meta() -> dict:
    """读安装记录（版本、来源 URL、时间）；没有/坏了返回空。"""
    path = install_dir() / "install.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def state() -> dict:
    """当前状态快照：给接口、体检、错误文案共用。"""
    ff = procutil.ffmpeg_exe()
    fp = procutil.ffprobe_exe()
    with _lock:
        snap = dict(_state)
    installing = bool(snap.get("installing"))
    phase = str(snap.get("phase") or "idle")
    ready = bool(ff)
    complete = bool(ff and fp)
    if not installing:
        if ready and complete:
            phase = "ready"
        elif phase not in ("error", "disabled"):
            phase = "ready" if ready else "idle"
    elif phase == "resolving":
        phase = "resolving"
    meta = _meta() if (ready or complete) else {}
    return {
        "ready": ready,
        "complete": complete,
        "ffmpeg": ff,
        "ffprobe": fp,
        "source": _source_of(ff),
        "ffprobe_source": _source_of(fp),
        "install_dir": str(install_dir()),
        "bin_dir": str(bin_dir()),
        "auto": auto_enabled(),
        "installing": installing,
        "phase": phase,
        "progress": 100 if (ready and not installing) else int(snap.get("progress") or 0),
        "downloaded": int(snap.get("downloaded") or 0),
        "total": int(snap.get("total") or 0),
        "error": str(snap.get("error") or ""),
        "url": str(sources()[0] if (installing and sources()) else meta.get("url") or ""),
        "meta": meta,
        "updated_at": float(snap.get("updated_at") or 0.0),
    }


def _set(**fields) -> None:
    """线程安全地更新运行态。"""
    with _lock:
        _state.update(fields)
        _state["updated_at"] = time.time()


def _snapshot() -> dict:
    """给 ensure 内部（锁内）用：只读内存状态，不查盘、不加锁。"""
    ff = procutil.ffmpeg_exe()
    fp = procutil.ffprobe_exe()
    return {
        "ready": bool(ff),
        "complete": bool(ff and fp),
        "ffmpeg": ff,
        "ffprobe": fp,
        "installing": bool(_state.get("installing")),
        "phase": "ready" if (ff and fp and not _state.get("installing")) else str(_state.get("phase") or "idle"),
        "progress": int(_state.get("progress") or 0),
        "error": str(_state.get("error") or ""),
    }


# ---------------------------------------------------------------------------
# 触发入口
# ---------------------------------------------------------------------------
def ensure(force: bool = False) -> dict:
    """确保有 ffmpeg：已就绪直接返回；缺了就在后台起一次安装（非阻塞、单飞）。"""
    if procutil.ffmpeg_exe() and procutil.ffprobe_exe() and not force:
        return state()
    if not auto_enabled() and not force:
        _set(phase="disabled", error="自动安装已关闭（SIMPLE_FFMPEG_AUTOINSTALL=0）")
        return state()
    start: threading.Thread | None = None
    with _lock:
        running = _thread is not None and _thread.is_alive()
        if running:
            return _snapshot()
        last_err = _state.get("phase") == "error" and not force
        recent = (time.time() - float(_state.get("attempted_at") or 0)) < _RETRY_AFTER
        if last_err and recent:
            return _snapshot()
        _state.update(installing=True, phase="resolving", progress=0, downloaded=0, total=0,
                      error="", url="", attempted_at=time.time(), updated_at=time.time())
        start = threading.Thread(target=_worker, name="ffmpeg-install", daemon=True)
        globals()["_thread"] = start
    if start is not None:
        start.start()
    return state()


def ensure_wait(timeout: float = 180.0) -> dict:
    """确保有 ffmpeg 并等安装结束（最长 ``timeout`` 秒）。

    给后台任务线程用（长视频合并、音频拼接）：缺了就地装，装完接着干。
    不要在 HTTP 请求处理里等太久——请求侧用 ``ensure()`` 后台起即可。
    """
    ensure()
    with _lock:
        worker = _thread
    if worker is not None and worker.is_alive():
        worker.join(timeout)
    return state()


# ---------------------------------------------------------------------------
# 安装流程（后台线程）
# ---------------------------------------------------------------------------
def _url_filename(url: str) -> str:
    try:
        name = os.path.basename(urllib.parse.urlsplit(url).path or "")
    except ValueError:
        name = ""
    if not name:
        name = "ffmpeg.zip"
    # 后缀必须是 zip/tar.xz/...，否则 _extract 按内容识别
    return re.sub(r"[^A-Za-z0-9._-]", "_", name)[-80:]


def _copy_stream(src, dst: Path) -> None:
    """流式拷贝（R8）：64KB 一块，不把整包读进内存。"""
    with open(dst, "wb") as out:
        shutil.copyfileobj(src, out, _CHUNK)


def _download_via(url: str, dest: Path, opener, timeout: float) -> None:
    """用指定 opener 把 url 流式下到 dest（先写 .part 再原子换名），带进度更新。"""
    part = dest.with_name(dest.name + ".part")
    req = urllib.request.Request(
        url, headers={"User-Agent": "tingyin-canvas/ffmpeg-setup", "Accept": "*/*"})
    last = 0.0
    try:
        with opener.open(req, timeout=timeout) as resp:
            try:
                total = int(resp.headers.get("Content-Length") or 0)
            except (TypeError, ValueError):
                total = 0
            _set(total=total, downloaded=0, progress=0)
            got = 0
            with open(part, "wb") as out:
                while True:
                    chunk = resp.read(_CHUNK)
                    if not chunk:
                        break
                    got += len(chunk)
                    if got > _MAX_DOWNLOAD:
                        raise RuntimeError(f"下载包超过上限（>{_MAX_DOWNLOAD // (1024 * 1024)} MB）")
                    out.write(chunk)
                    now = time.time()
                    if now - last >= 0.3:
                        last = now
                        _set(downloaded=got, total=total,
                             progress=int(got * 100 / total) if total else 0)
        if got < 100 * 1024:
            raise RuntimeError(f"下载内容过小（{got} 字节），可能被代理/防火墙拦截")
        _set(downloaded=got, total=total or got, progress=100)
        os.replace(part, dest)
    finally:
        try:
            if part.exists():
                part.unlink()
        except OSError:
            pass


def _openers() -> tuple:
    """下载用的网络路径：先系统/环境代理，再直连（代理不通时不至于整个自动安装失败）。"""
    return (
        ("系统代理", urllib.request.build_opener(), 20.0),
        ("直连", urllib.request.build_opener(urllib.request.ProxyHandler({})), 30.0),
    )


def _download(url: str, dest: Path) -> None:
    """流式下载；先按系统/环境代理，失败再直连。"""
    dest.parent.mkdir(parents=True, exist_ok=True)
    last: Exception | None = None
    for label, opener, timeout in _openers():
        try:
            _download_via(url, dest, opener, timeout)
            return
        except urllib.error.HTTPError:
            raise               # 4xx/5xx 换网络路径也一样，直接换下一个下载源
        except Exception as exc:  # noqa: BLE001 - 网络/SSL 失败换下一种路径
            last = exc
            diag.note("ffmpeg_setup.download", f"{label} {type(exc).__name__}: {exc}")
    if last is not None:
        raise last


def _wanted_name(basename: str) -> str | None:
    """压缩包内文件名 → 工具名（ffmpeg / ffprobe），不匹配返回 None。

    两种命名都认：Windows 包是 ``ffmpeg.exe``，Linux/macOS 包是 ``ffmpeg``。
    """
    low = basename.lower()
    for name in _NAMES:
        if low in (name, name + ".exe"):
            return name
    return None


def _extract(archive: Path, staging: Path) -> dict[str, Path]:
    """从 zip / tar.xz 中只挑 ffmpeg 与 ffprobe 的可执行文件（不整包解压）。"""
    found: dict[str, Path] = {}
    staging.mkdir(parents=True, exist_ok=True)
    if zipfile.is_zipfile(archive):
        with zipfile.ZipFile(archive) as zf:
            for info in zf.infolist():
                if info.is_dir():
                    continue
                member = info.filename.replace("\\", "/")
                name = _wanted_name(member.rsplit("/", 1)[-1])
                if not name:
                    continue
                # 同名的文档/示例跳过；优先 bin/ 目录下的那个
                if name in found and "/bin/" not in ("/" + member).lower():
                    continue
                dst = staging / _tool_name(name)
                with zf.open(info) as src, open(dst, "wb") as out:
                    shutil.copyfileobj(src, out, _CHUNK)
                found[name] = dst
        return found
    try:
        tf = tarfile.open(archive, "r:*")
    except (tarfile.TarError, OSError) as exc:
        raise RuntimeError(f"无法识别的压缩包：{type(exc).__name__}") from exc
    with tf:
        for member in tf.getmembers():
            if not member.isfile():
                continue
            path = member.name.replace("\\", "/")
            name = _wanted_name(path.rsplit("/", 1)[-1])
            if not name:
                continue
            if name in found and "/bin/" not in ("/" + path).lower():
                continue
            src = tf.extractfile(member)
            if src is None:
                continue
            dst = staging / _tool_name(name)
            with src, open(dst, "wb") as out:
                shutil.copyfileobj(src, out, _CHUNK)
            found[name] = dst
    return found


def _replace_with_retry(tmp: Path, target: Path) -> None:
    """tmp → 目标；Windows 上目标正被占用时瞬时 PermissionError 重试几次（AGENTS 已知坑）。"""
    last: Exception | None = None
    for attempt in range(5):
        try:
            os.replace(tmp, target)
            return
        except PermissionError as exc:
            last = exc
            time.sleep(0.2 * (attempt + 1))
    if last is not None:
        raise last


def _verify(path: Path, name: str) -> str:
    """校验可执行文件：体积下限 + `-version`；返回版本行（拿不到空串）。"""
    size = path.stat().st_size if path.is_file() else 0
    if size < _MIN_SIZE[name]:
        raise RuntimeError(f"{target_name(name)} 体积异常（{size} 字节）")
    try:
        proc = procutil.run_hidden([str(path), "-version"], timeout=_VERIFY_TIMEOUT)
        text = (proc.stdout or b"").decode("utf-8", "ignore").strip()
        if proc.returncode == 0 and text:
            return text.splitlines()[0][:120]
        diag.note("ffmpeg_setup.verify", detail=f"{name} rc={proc.returncode} size={size}")
    except (OSError, ValueError) as exc:
        # 极端环境（沙箱禁止子进程）跑不动 -version：体积达标就先认，真实使用时再看
        diag.note("ffmpeg_setup.verify_exc", exc, name)
    except Exception as exc:  # noqa: BLE001 - subprocess.TimeoutExpired 等
        diag.note("ffmpeg_setup.verify_exc", exc, name)
    return ""


def target_name(name: str) -> str:
    return _tool_name(name)


def _install_binaries(found: dict[str, Path]) -> dict:
    """把挑出来的可执行文件原子换入 ``bin_dir()`` 并校验；返回 {版本} 信息。"""
    if "ffmpeg" not in found:
        raise RuntimeError("下载包里没有 ffmpeg 可执行文件")
    dest_dir = bin_dir()
    dest_dir.mkdir(parents=True, exist_ok=True)
    placed: dict[str, Path] = {}
    for name in _NAMES:
        src = found.get(name)
        if not src or not src.is_file():
            continue
        dst = dest_dir / _tool_name(name)
        tmp = dst.with_name(dst.name + "." + uuid.uuid4().hex[:8] + ".tmp")
        try:
            with open(src, "rb") as fh:
                _copy_stream(fh, tmp)
            if not sysenv.IS_WINDOWS:
                try:
                    os.chmod(tmp, 0o755)
                except OSError:
                    pass
            if tmp.stat().st_size < _MIN_SIZE[name]:
                raise RuntimeError(f"{_tool_name(name)} 体积异常（{tmp.stat().st_size} 字节）")
            _replace_with_retry(tmp, dst)
        finally:
            try:
                if tmp.exists():
                    tmp.unlink()
            except OSError:
                pass
        placed[name] = dst
    if "ffprobe" not in placed:
        raise RuntimeError("下载包里缺 ffprobe")
    versions = {name: _verify(path, name) for name, path in placed.items()}
    return {"versions": versions, "bin": str(dest_dir)}


def _write_meta(url: str, info: dict, archive_name: str) -> None:
    """落安装记录（tmp + os.replace，R2）；记录失败不影响安装结果。"""
    data = {
        "installed_at": time.time(),
        "url": url,
        "archive": archive_name,
        "bin_dir": bin_dir().as_posix(),
        "versions": info.get("versions") or {},
        "platform": sys.platform,
    }
    target = install_dir() / "install.json"
    tmp = target.with_name(target.name + "." + uuid.uuid4().hex[:6] + ".tmp")
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
        _replace_with_retry(tmp, target)
    except OSError as exc:
        diag.note("ffmpeg_setup.meta", exc, str(target))
    finally:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass


def _worker() -> None:
    """后台安装：逐个下载源尝试 → 解压挑选 → 原子换入 → 校验 → 成功/报错。"""
    ok = False
    err = ""
    url = ""
    archive_name = ""
    reasons: list[str] = []
    try:
        urls = sources()
        if not urls:
            raise RuntimeError(
                "当前平台没有默认可用的 ffmpeg 静态下载源；请手动安装，"
                "或设置 SIMPLE_FFMPEG_URL 指向可访问的 zip/tar.xz")
        base = install_dir()
        dl_dir = base / "download"
        dl_dir.mkdir(parents=True, exist_ok=True)
        for item in urls:
            url = item
            archive_name = _url_filename(item)
            archive = dl_dir / archive_name
            try:
                _set(phase="downloading", url=item, error="", progress=0,
                     downloaded=0, total=0)
                _download(item, archive)
                _set(phase="extracting")
                staging = base / (".staging-" + uuid.uuid4().hex[:10])
                try:
                    found = _extract(archive, staging)
                    info = _install_binaries(found)
                finally:
                    shutil.rmtree(staging, ignore_errors=True)
                _write_meta(item, info, archive_name)
                ok = True
                err = ""
                break
            except Exception as exc:  # noqa: BLE001 - 换下一个源
                err = f"{item} -> {type(exc).__name__}: {exc}"
                reasons.append(err)
                diag.note("ffmpeg_setup.source", err[:500])
                continue
            finally:
                try:
                    if archive.exists():
                        archive.unlink()
                except OSError:
                    pass
        if not ok and reasons:
            err = "；".join(reasons[-2:])
    except Exception as exc:  # noqa: BLE001
        err = f"{type(exc).__name__}: {exc}"
        diag.note("ffmpeg_setup.worker", exc)
    finally:
        with _lock:
            if ok:
                _state.update(installing=False, phase="done", progress=100, error="",
                              url=url, updated_at=time.time())
            else:
                _state.update(installing=False, phase="error", error=err or "未知错误",
                              updated_at=time.time())
        if ok:
            print(f"[ffmpeg] 自动安装完成：{bin_dir()}", flush=True)
        elif err:
            print(f"[ffmpeg] 自动安装失败：{err}", flush=True)


def reset_for_tests() -> None:
    """单测复位运行态（只清内存，不动磁盘）。"""
    global _thread
    with _lock:
        _thread = None
        _state.update(installing=False, phase="idle", progress=0, downloaded=0, total=0,
                      error="", url="", attempted_at=0.0, updated_at=0.0)
