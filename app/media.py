# -*- coding: utf-8 -*-
"""媒体文件解析、缩略图与尺寸读取。

画布里的媒体有三类 URL：
  /assets/input/<file>、/assets/output/<file>   本地资源库
  /api/view?filename=..&type=input|output       ComfyUI 输入/输出（旧画布大量使用）
  http(s)://...                                 远程（只做代理/缩略图，不落库）
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.parse
from pathlib import Path
from typing import Optional

from . import config, diag, procutil

_PREVIEW_CACHE: dict[str, str] = {}
_VIDEO_SIZE_CACHE: dict[tuple[str, int, int], tuple[int, int]] = {}
_DURATION_CACHE: dict[tuple[str, int, int], int] = {}
VIDEO_EXTS = frozenset({".mp4", ".webm", ".mov", ".m4v", ".mkv", ".avi"})

# 元数据（视频像素 / 音视频时长）落盘缓存：key 是「路径 + mtime + 大小」的 sha1。
# 内存缓存一重启就空了，刷新一张 14 段的长视频画布会重新对每个视频 spawn 一次
# ffprobe；落一份盘后每个文件整个生命周期只探一次。
_META_FILE = "media_meta.json"
_META: Optional[dict] = None
_META_LOCK = threading.Lock()
_META_LIMIT = 8000

# 同一文件同一产物的并发请求只让一个去 spawn ffmpeg/ffprobe，其余等它落盘后直接命中。
# 前端一次刷新会给同一个视频同时要 96/200/400/640/800 多个档位，不加单飞时
# 5 个请求各抽一次首帧（14 段 = 70 次 ffmpeg，截图里那堆黑框就是这么来的）。
_LOCKS: dict[str, threading.Lock] = {}
_LOCKS_GUARD = threading.Lock()


def _key_lock(key: str) -> threading.Lock:
    with _LOCKS_GUARD:
        lock = _LOCKS.get(key)
        if lock is None:
            lock = _LOCKS[key] = threading.Lock()
        return lock


def _file_key(path: Path) -> Optional[tuple[str, int, int]]:
    try:
        st = path.stat()
    except OSError:
        return None
    return (str(path), st.st_mtime_ns, st.st_size)


def _meta_digest(key: tuple[str, int, int]) -> str:
    return hashlib.sha1(f"{key[0]}|{key[1]}|{key[2]}".encode("utf-8", "ignore")).hexdigest()


def _load_meta() -> dict:
    global _META
    if _META is not None:
        return _META
    try:
        raw = json.loads((config.PREVIEW_DIR / _META_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raw = {}
    _META = raw if isinstance(raw, dict) else {}
    return _META


def _meta_get(key: tuple[str, int, int], field: str):
    with _META_LOCK:
        entry = _load_meta().get(_meta_digest(key))
        return entry.get(field) if isinstance(entry, dict) else None


def _meta_put(key: tuple[str, int, int], field: str, value) -> None:
    with _META_LOCK:
        store = _load_meta()
        digest = _meta_digest(key)
        entry = store.get(digest)
        if not isinstance(entry, dict):
            entry = store[digest] = {}
        entry[field] = value
        if len(store) > _META_LIMIT:
            for stale in list(store)[: len(store) - _META_LIMIT // 2]:
                store.pop(stale, None)
        try:
            config.PREVIEW_DIR.mkdir(parents=True, exist_ok=True)
            target = config.PREVIEW_DIR / _META_FILE
            tmp = target.with_name(target.name + f".{os.getpid()}.tmp")
            tmp.write_text(json.dumps(store, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, target)
        except OSError as exc:
            diag.note("media.meta_save", exc, str(target))


def _safe_name(name: str) -> str:
    return os.path.basename(str(name or "").replace("\\", "/"))


def _search_roots() -> list[Path]:
    return [config.INPUT_DIR, config.OUTPUT_DIR, *(Path(p) for p in config.LEGACY_ASSET_ROOTS)]


def resolve_asset_url(url: str) -> Optional[Path]:
    """把 /assets/<type>/<file> 映射到磁盘；本地优先，其次只读历史根目录。"""
    raw = str(url or "").strip().split("?", 1)[0].split("#", 1)[0]
    if not raw.startswith("/assets/"):
        return None
    rel = urllib.parse.unquote(raw[len("/assets/"):]).replace("\\", "/").strip("/")
    if not rel or ".." in rel.split("/"):
        return None
    kind, _, rest = rel.partition("/")
    if kind not in {"input", "output"} or not rest:
        return None
    primary = config.INPUT_DIR if kind == "input" else config.OUTPUT_DIR
    candidate = primary / rest
    if candidate.is_file():
        return candidate
    for root in config.LEGACY_ASSET_ROOTS:
        candidate = Path(root) / kind / rest
        if candidate.is_file():
            return candidate
    return None


def resolve_local_media(url: str) -> Optional[Path]:
    """解析 /assets/... 与 /api/view?...（本地落盘副本）为磁盘路径。"""
    path = resolve_asset_url(url)
    if path:
        return path
    raw = str(url or "").strip()
    if raw.startswith("/api/view"):
        query = urllib.parse.parse_qs(urllib.parse.urlparse(raw).query)
        filename = _safe_name((query.get("filename") or [""])[0])
        file_type = (query.get("type") or ["input"])[0]
        subfolder = (query.get("subfolder") or [""])[0]
        return resolve_comfy_local(filename, file_type, subfolder)
    return None


def resolve_ref(url: str) -> Optional[Path]:
    """一条素材引用 → 磁盘路径（画布/契约里的引用都走这一份口径）。

    认三种写法：
      ``/assets/input|output/<file>``、``/api/view?filename=...``、裸文件名。
    裸文件名**先 input 后 output**：画布上传落在 ComfyUI input，历史产物只在
    assets/output。外部渠道（豆包上传、通用 REST 内联）不该各自再写一遍——
    2026-12-04 豆包带参考图就失败，就是只认了 /assets/，而画布发的是
    ComfyUI 文件名 ``comfy_1796225630_9a2f03e398.png``。
    """
    text = str(url or "").strip()
    if not text:
        return None
    path = resolve_asset_url(text) or resolve_local_media(text)
    if path:
        return path
    if text.startswith(("http://", "https://", "data:")):
        return None
    bare = _safe_name(text.replace("\\", "/"))
    if not bare:
        return None
    return resolve_comfy_local(bare, "input") or resolve_comfy_local(bare, "output")


def adopt_file(ref: str) -> str:
    """把「项目之外」的磁盘素材收编进 assets/input，返回库内引用。

    画布引用、上传接口返回的 URL、ComfyUI 文件名都能被 resolve_local_media 认出；
    但从桌面 / 剪贴板直接扔进来的绝对路径认不出（云端更不该去读本机任意路径）。
    这里复制一份再走既有链路：ComfyUI 能上传、外部厂商能收到链接、审计报文里
    也只留项目内路径。认不出来的原样返回，让上层照旧报错。
    """
    text = str(ref or "").strip()
    if not text or text.startswith(("http://", "https://")):
        return text
    try:
        if resolve_local_media(text):
            return text
    except OSError:
        return text
    candidate = Path(text).expanduser()
    if not candidate.is_file() or candidate.suffix.lower() not in config.MEDIA_EXTS:
        return text
    name = _adopted_name(candidate.suffix.lower())
    try:
        target = media_path_for_save(name, "input")
        shutil.copyfile(candidate, target)
    except OSError as exc:
        diag.note("media.adopt", exc, detail=text[:200])
        return text
    if config.kind_of(target.name) == "video":
        schedule_warm_video(target)
    return output_url(target.name, "input")


def _adopted_name(suffix: str) -> str:
    """收编后的库内文件名：时间戳 + 自增序号，避开同秒同名覆盖。"""
    stamp = time.strftime("%Y%m%d_%H%M%S")
    base = f"adopt_{stamp}"
    for index in range(1, 100):
        name = f"{base}_{index}{suffix}"
        if not (config.INPUT_DIR / name).exists():
            return name
    return f"{base}_{os.getpid()}{suffix}"


def resolve_comfy_local(filename: str, file_type: str = "input", subfolder: str = "") -> Optional[Path]:
    """在本地（资源库 / 历史根目录 / ComfyUI 安装目录）查找 ComfyUI 文件名。"""
    filename = _safe_name(filename)
    if not filename:
        return None
    file_type = "output" if file_type == "output" else "input"
    local_base = config.INPUT_DIR if file_type == "input" else config.OUTPUT_DIR
    roots = [local_base]
    for root in config.LEGACY_ASSET_ROOTS:
        roots.append(Path(root) / file_type)
    roots.extend(config.comfy_media_dirs(file_type))
    sub = str(subfolder or "").replace("\\", "/").strip("/")
    for base in roots:
        candidate = base / sub / filename if sub else base / filename
        try:
            if sub and base.resolve() not in candidate.resolve().parents:
                continue
        except OSError:
            continue
        if candidate.is_file():
            return candidate
    return None


def media_path_for_save(filename: str, kind: str = "output") -> Path:
    base = config.INPUT_DIR if kind == "input" else config.OUTPUT_DIR
    base.mkdir(parents=True, exist_ok=True)
    return base / _safe_name(filename)


def output_url(filename: str, kind: str = "output") -> str:
    return f"/assets/{kind}/{urllib.parse.quote(_safe_name(filename))}"


def content_type_for(path: Path | str) -> str:
    return config.MIME_TYPES.get(os.path.splitext(str(path))[1].lower(), "application/octet-stream")


def file_sha1(path: Path, limit: int = 64 * 1024 * 1024) -> str:
    digest = hashlib.sha1()
    with open(path, "rb") as handle:
        remaining = limit
        while remaining > 0:
            chunk = handle.read(min(1024 * 1024, remaining))
            if not chunk:
                break
            digest.update(chunk)
            remaining -= len(chunk)
    return digest.hexdigest()


def image_size(path: Path | str) -> tuple[int, int]:
    try:
        from PIL import Image

        with Image.open(path) as image:
            return int(image.width), int(image.height)
    except Exception:
        return 0, 0


def video_size(path: Path | str) -> tuple[int, int]:
    """视频像素宽高（ffprobe，内存 + 落盘缓存，并发单飞）。"""
    p = Path(path)
    key = _file_key(p)
    if key is None:
        return 0, 0
    mem = (key[0], key[1], key[2])
    hit = _VIDEO_SIZE_CACHE.get(mem)
    if hit is not None:
        return hit
    digest = _meta_digest(key)
    with _key_lock("size:" + digest):
        hit = _VIDEO_SIZE_CACHE.get(mem)
        if hit is not None:
            return hit
        disk = _meta_get(key, "size")
        if isinstance(disk, list) and len(disk) == 2:
            try:
                w, h = int(disk[0]), int(disk[1])
            except (TypeError, ValueError):
                w = h = 0
            if w > 0 and h > 0:
                _remember_size(mem, (w, h))
                return w, h
        probe = procutil.ffprobe_exe()
        if not probe:
            diag.note("media.video_size", detail="ffprobe not available")
            return 0, 0
        try:
            proc = procutil.run_hidden(
                [probe, "-v", "error", "-select_streams", "v:0",
                 "-show_entries", "stream=width,height",
                 "-of", "csv=p=0:s=x", str(p)],
                timeout=15,
            )
            if proc.returncode != 0:
                diag.note("media.video_size.rc",
                          detail=f"rc={proc.returncode} {proc.stderr[:120]!r}")
                return 0, 0
            line = proc.stdout.decode("utf-8", "ignore").strip().splitlines()[0]
            parts = line.split("x")
            if len(parts) >= 2:
                w, h = int(parts[0]), int(parts[1])
                if w > 0 and h > 0:
                    _remember_size(mem, (w, h))
                    _meta_put(key, "size", [w, h])
                    return w, h
        except (OSError, ValueError, IndexError, subprocess.SubprocessError) as exc:
            diag.note("media.video_size", exc, str(p))
    return 0, 0


def _remember_size(key: tuple[str, int, int], pair: tuple[int, int]) -> None:
    if len(_VIDEO_SIZE_CACHE) > 512:
        _VIDEO_SIZE_CACHE.clear()
    _VIDEO_SIZE_CACHE[key] = pair


def duration_ms(path: Path | str) -> int:
    """音视频时长（毫秒）。没有 ffprobe 时返回 0，不阻断登记；落盘缓存同 video_size。"""
    p = Path(path)
    key = _file_key(p)
    if key is None:
        return 0
    mem = (key[0], key[1], key[2])
    if mem in _DURATION_CACHE:
        return _DURATION_CACHE[mem]
    digest = _meta_digest(key)
    with _key_lock("dur:" + digest):
        if mem in _DURATION_CACHE:
            return _DURATION_CACHE[mem]
        disk = _meta_get(key, "dur")
        if isinstance(disk, int) and disk > 0:
            _remember_duration(mem, disk)
            return disk
        probe = procutil.ffprobe_exe()
        if not probe:
            return 0
        try:
            proc = procutil.run_hidden(
                [probe, "-v", "error", "-show_entries", "format=duration",
                 "-of", "default=nw=1:nk=1", str(p)],
                timeout=15,
            )
            if proc.returncode != 0:
                return 0
            text = proc.stdout.decode("utf-8", "ignore").strip()
            ms = int(round(float(text) * 1000)) if text else 0
            if ms > 0:
                _remember_duration(mem, ms)
                _meta_put(key, "dur", ms)
            return ms
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            diag.note("media.duration_ms", exc, str(p))
            return 0


def _remember_duration(key: tuple[str, int, int], ms: int) -> None:
    if len(_DURATION_CACHE) > 512:
        _DURATION_CACHE.clear()
    _DURATION_CACHE[key] = ms


def _has_ffmpeg() -> bool:
    return bool(procutil.ffmpeg_exe())


def _video_poster(path: Path, width: int) -> Optional[Path]:
    ff = procutil.ffmpeg_exe()
    if not ff:
        return None
    fd, frame = tempfile.mkstemp(prefix="storyboard_frame_", suffix=".jpg")
    os.close(fd)
    try:
        cmd = [
            ff, "-hide_banner", "-loglevel", "error", "-y",
            "-ss", "0.5", "-i", str(path), "-frames:v", "1",
            "-vf", f"scale='min({width},iw)':-2", frame,
        ]
        proc = procutil.run_hidden(cmd, timeout=60)
        if proc.returncode != 0 or not os.path.exists(frame) or os.path.getsize(frame) <= 0:
            diag.note("media.video_poster", detail=f"rc={proc.returncode} {proc.stderr[:160]!r}")
            return None
        return Path(frame)
    except Exception as exc:                 # noqa: BLE001 - 抽帧失败一律降级为「无预览」
        diag.note("media.video_poster", exc, str(path))
        return None
    finally:
        # 成功时文件会在保存后删除；失败时这里也删除
        if os.path.exists(frame) and not os.path.getsize(frame):
            try:
                os.remove(frame)
            except OSError:
                pass


# 视频首帧只抽一次：抽帧产物与档位无关，实测每抽一次 150-180ms。
# 原实现每个档位各跑一次 ffmpeg（声明了 5 档 = 5 次），235 个视频首访要跑上千次，
# 打开画布时 CPU 全被 ffmpeg 占住 —— 这里落一份盘，各档位从同一帧缩放。
_VIDEO_FRAME_WIDTH = 640      # 前端实际用到的最宽档（卡片主图）；更宽的请求单独抽
_VIDEO_FRAME_MIN = 96         # 小于这个宽度没必要单独抽，直接从已有帧缩


def video_frame_path(source: Path) -> Path:
    """抽帧产物的缓存位置。key 与 preview_target 同构：源文件 + mtime。"""
    key = hashlib.sha1(
        f"frame|{source}|{source.stat().st_mtime_ns}".encode("utf-8", "ignore")
    ).hexdigest()
    return config.PREVIEW_DIR / f"vf_{key}.jpg"


def _video_frame(source: Path, width: int) -> Optional[Path]:
    """返回首帧图片路径；width 超过默认抽帧宽度时按该宽度单独抽。

    同一首帧的并发请求单飞：前端刷新时一张卡同时要多个档位，不单飞就会每个
    档位各 spawn 一次 ffmpeg —— 画面能对，但白烧 CPU、还弹一串进程。
    """
    want = _VIDEO_FRAME_WIDTH if width <= _VIDEO_FRAME_WIDTH else width
    if want < _VIDEO_FRAME_MIN:
        want = _VIDEO_FRAME_WIDTH
    target = video_frame_path(source)
    if want != _VIDEO_FRAME_WIDTH:
        target = target.with_name(target.stem + f"_{want}.jpg")
    if target.is_file():
        return target
    with _key_lock("frame:" + str(target)):
        if target.is_file():
            return target
        config.PREVIEW_DIR.mkdir(parents=True, exist_ok=True)
        frame = _video_poster(source, want)
        if not frame:
            return None
        try:
            # 并发请求同一源时可能各抽一次，但落盘走 os.replace 原子替换，内容一致
            os.replace(frame, target)
            return target
        except OSError:
            # 临时帧在系统 tmp、缓存目录在 SIMPLE_HOME，两者常不在同一文件系统
            # （Linux /tmp 独立挂载、Windows 跨盘），os.replace 抛 EXDEV——
            # 2026-12-23 第三卷实测 235 个 mp4 预览全 415 就是这里吞掉的。
            # 退回 shutil.move（跨盘复制+删除），与 routes_media 截帧同口径。
            try:
                shutil.move(str(frame), str(target))
                return target
            except OSError:
                try:
                    os.remove(frame)
                except OSError:
                    pass
                return target if target.is_file() else None


# 缩略图档位的长边上限。1K 源（1024）就是原样出图；2K / 4K 源按原分辨率等比缩到
# 这个上限以内，不再一律压到 2048（4K 会被压掉一半，放大后仍发糊）。
# webp 编码耗时与内存随长边平方增长，慢机器用 SIMPLE_PREVIEW_MAX 收窄。
_PREVIEW_MAX_DEFAULT = 4096
_PREVIEW_MAX_FLOOR = 512


def preview_max_width() -> int:
    raw = str(os.environ.get("SIMPLE_PREVIEW_MAX") or "").strip()
    try:
        value = int(raw) if raw else _PREVIEW_MAX_DEFAULT
    except ValueError:
        value = _PREVIEW_MAX_DEFAULT
    return max(_PREVIEW_MAX_FLOOR, min(8192, value))


def preview_width(source: Path, spec: object = None) -> int:
    """把「档位」解析成实际长边像素。

    spec 的三种写法：
      数字（``640`` / ``1280``）  固定档位，前端 ``thumbUrlFor(url, w)`` 用它；
      ``auto`` / 空 / ``0``      自适应：取源图长边（**1K 基准**——源多宽就出多宽，
                                 不放大），视频与读不到尺寸的文件退回默认抽帧宽；
      其它                       当默认抽帧宽处理（``thumbUrlFor`` 只发数字或 auto）。

    上限统一为 :func:`preview_max_width`（默认 4096）。**单一实现**：
    ``preview_target`` 的缓存 key、``preview_path`` 的实际缩放、路由参数解析都走这里，
    任何一处另算都会出现「以为命中另一档、其实另存了一份」。
    """
    raw = str(spec if spec is not None else "auto").strip().lower()
    if raw in {"", "auto", "0", "full", "origin"}:
        width, height = image_size(source)
        limit = max(int(width), int(height))
        if not limit:                       # 视频 / 损坏文件：没有 PIL 尺寸可读
            limit = _VIDEO_FRAME_WIDTH
    else:
        try:
            limit = int(float(raw))
        except (TypeError, ValueError):
            limit = _VIDEO_FRAME_WIDTH
    return max(64, min(preview_max_width(), limit))


def preview_target(source: Path, width: object = None) -> Path:
    """缩略图缓存文件的位置。key 只由「源文件 + 宽度 + mtime」决定：
    源文件一改 mtime 就变，旧缓存自然失效，所以这条路径可以放心长期缓存。

    **单一实现**：preview_path 与 preview_cached 都走这里，两处各写一遍 key
    迟早会出现「以为命中、其实另存了一份」。
    """
    width = preview_width(source, width)
    key = hashlib.sha1(f"{source}|{width}|{source.stat().st_mtime_ns}".encode("utf-8", "ignore")).hexdigest()
    return config.PREVIEW_DIR / f"{key}.webp"


def preview_cached(source: Path, width: object = None) -> bool:
    """这个档位是否已生成过。预热脚本用它区分「要生成」和「已就绪」，不触发计算。"""
    try:
        return preview_target(source, width).is_file()
    except OSError:
        return False


# 前端 `thumbUrlFor(url, w)` 实际用到的档位（卡片主图 / 列表缩略 / chip）。
# 96/200/400/800 与 h3-canvas.js 的 THUMB_TIERS 对齐：卡片按「屏幕像素 × DPR」
# 吸附档位，近景吃 800、远景吃 96；1600 只在画布放大到 200% 以上或手动选 4K 时
# 才会要，不预热（省 CPU）。这是产品参数，可用环境变量覆盖：
# 同一张图被请求其中一档时，其余档位在后台补齐，这样「新画布第一次打开慢 3 秒」
# 不会在每张新图上重演。置 SIMPLE_PREVIEW_WARM=0 可关。
_DEFAULT_WARM_WIDTHS = (96, 200, 400, 800)
_warm_started: set[str] = set()
_warm_lock = threading.Lock()


def _declared_widths() -> tuple[int, ...]:
    raw = os.environ.get("SIMPLE_PREVIEW_WIDTHS", "").strip()
    if not raw:
        return _DEFAULT_WARM_WIDTHS
    out = [int(p) for p in raw.replace("，", ",").split(",") if p.strip().isdigit()]
    return tuple(out) or _DEFAULT_WARM_WIDTHS


def _warm_siblings_async(source: Path, skip_width: int) -> None:
    """某个档位刚生成完，后台把同一源文件的其它声明档位也算好。

    只影响「下一次谁要这一档」，不改变任何返回内容；daemon 线程 + 每源文件只起
    一次，出问题最多是缓存没补齐，不会阻塞请求，也不会拖住进程退出。
    """
    if os.environ.get("SIMPLE_PREVIEW_WARM", "1") == "0":
        return
    declared = _declared_widths()
    if skip_width not in declared:
        # auto 档（源图长边）与声明档位无关：它自己不缺其它档位，预热只是白算 5 次。
        return
    todo = [w for w in declared if w != skip_width]
    if not todo:
        return
    key = str(source)
    with _warm_lock:
        if key in _warm_started:
            return
        _warm_started.add(key)

    def run() -> None:
        for w in todo:
            try:
                if not preview_cached(source, w):
                    preview_path(source, w)
            except Exception:      # noqa: BLE001 - 预热失败不影响任何请求
                continue

    threading.Thread(target=run, name="preview-warm", daemon=True).start()


def preview_path(source: Path, width: object = None) -> Optional[Path]:
    """返回 webp 缩略图路径（带磁盘缓存）。视频用 ffmpeg 抽首帧。

    width 认数字档位与 ``auto``（见 preview_width）；这里只解析一次，
    缓存 key 与实际缩放用同一个值。
    """
    width = preview_width(source, width)
    target = preview_target(source, width)
    if target.is_file():
        return target

    config.PREVIEW_DIR.mkdir(parents=True, exist_ok=True)
    kind = config.kind_of(source.name)
    if kind == "video":
        frame = _video_frame(source, width)     # 抽一次帧，各档位共用
        if not frame:
            return None
        try:
            from PIL import Image, ImageOps

            with Image.open(frame) as image:
                img = ImageOps.exif_transpose(image).copy()
                img.thumbnail((width, width))
                img.convert("RGB").save(target, format="WEBP", quality=80, method=1)
            return target
        except Exception:
            return None

    if kind != "image":
        return None
    try:
        from PIL import Image, ImageOps

        with Image.open(source) as image:
            img = ImageOps.exif_transpose(image)
            img.thumbnail((width, width))
            if img.mode in ("RGBA", "LA", "P"):
                img = img.convert("RGBA")
                img.save(target, format="WEBP", quality=80, method=1)
            else:
                img.convert("RGB").save(target, format="WEBP", quality=80, method=1)
        _warm_siblings_async(source, width)   # 顺手把其它档位算好，下次不用再等
        return target
    except Exception:
        return None


# --------------------------------------------------------------------------- #
# 视频产物落盘即预热：成片一出就备好尺寸/时长/首帧/卡片各档位缩略图
# --------------------------------------------------------------------------- #
# 以前全靠「打开画布时前端来要」才现算：14 段长视频画布每次刷新都要对每个
# 视频跑 ffprobe + ffmpeg（多档位并发还会多抽几次）。现在生成/合并/上传落盘
# 那一刻就在后台线程备齐，打开画布全部命中磁盘缓存、零进程启动。
# 预热是幂等的：已存在的缓存只做一次 stat。线程是 daemon，失败只记 diag，
# 绝不影响出片主流程。
_WARM_WIDTHS = (96, 200, 400, 640, 800)
_WARM_PENDING: set[str] = set()
_WARM_LOCK = threading.Lock()


def warm_video(source: Path | str) -> bool:
    """把一个视频的首帧 / 各档位缩略图 / 像素尺寸 / 时长一次备齐。"""
    p = Path(source)
    try:
        if not p.is_file() or p.suffix.lower() not in VIDEO_EXTS:
            return False
    except OSError:
        return False
    try:
        video_size(p)
        duration_ms(p)
        _video_frame(p, _VIDEO_FRAME_WIDTH)
        for w in _WARM_WIDTHS:
            preview_path(p, w)
        return True
    except Exception as exc:                 # noqa: BLE001 - 预热失败不影响主流程
        diag.note("media.warm_video", exc, str(p))
        return False


def schedule_warm_video(source: Path | str) -> None:
    """产物落盘后异步预热（同一路径同时只起一个线程）。"""
    p = str(source)
    with _WARM_LOCK:
        if p in _WARM_PENDING:
            return
        _WARM_PENDING.add(p)

    def run() -> None:
        try:
            warm_video(p)
        finally:
            with _WARM_LOCK:
                _WARM_PENDING.discard(p)

    threading.Thread(target=run, name="video-warm", daemon=True).start()
