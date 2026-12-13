# -*- coding: utf-8 -*-
"""上传收件：一边收一边落盘，收多少知道多少。

为什么不用 `UploadFile`
----------------------
Starlette 的 `UploadFile` 在 1MB 以上会先 spool 到系统临时目录，请求体读完我们才
拿到句柄，再 `copyfileobj` 到业务目录 —— **一个 7GB 的包要占两倍磁盘、走两遍 IO**，
而且这期间后端完全不知道收了多少：页面只能干等，用户以为卡死了。
这里直接读 `request.stream()`，用仓库已有的 `python-multipart`（R5 白名单内，不引新依赖）
按回调切 part，**边收边写目标文件**，顺带把 `done_bytes` 喂给进度层。

工程约束
--------
* 写盘走 `run_in_threadpool`（R7：`async def` 里不做同步大文件写）：攒到 4MB 再写一次，
  7GB 大约 1750 次调度，而不是每 64KB 一次。
* 上限先看 `Content-Length` 当场 413，边收边数再兜一层（没有长度的分块上传也拦得住）。
* 出错只留「没写完的那个文件被删掉」，不碰同目录里别的包（R2：只增不毁）。
* 文件名只当标签用，落盘名一律自己生成（`uuid` + 扩展名）——不信任客户端的路径。
"""
from __future__ import annotations

import re
import shutil
import uuid
from pathlib import Path
from typing import Any, Callable, Optional

try:                                    # 新版包名；老版本（>=0.0.9）只有 multipart
    from python_multipart import MultipartParser
    from python_multipart.exceptions import MultipartParseError
except ImportError:                     # pragma: no cover - 只有装老版本才走这里
    from multipart import MultipartParser
    from multipart.exceptions import MultipartParseError

from starlette.concurrency import run_in_threadpool

# 每次写盘的批量：太小调度太密，太大失败时白丢一截。
FLUSH_BYTES = 4 * 1024 * 1024
# 单个表单字段的上限（project / project_mode 这类短文本，给足余量即可）。
MAX_FIELD_BYTES = 64 * 1024
# 一次请求最多几个 part：防止有人拿几十万个小 part 打爆回调。
MAX_PARTS = 64

_CD_NAME = re.compile(r'name\*?=(?:"([^"]*)"|([^;]+))', re.I)
_CD_FILE = re.compile(r'filename\*?=(?:"([^"]*)"|([^;]+))', re.I)
_EXT = re.compile(r"(\.[A-Za-z0-9]{1,8})$")


class UploadError(Exception):
    """收件失败：`status` 直接给路由翻译成 HTTP 码。"""

    def __init__(self, detail: str, status: int = 400):
        self.detail = detail
        self.status = status
        super().__init__(detail)


def _decode(raw: Any) -> str:
    if isinstance(raw, (bytes, bytearray)):
        return bytes(raw).decode("utf-8", errors="replace")
    return str(raw or "")


def _header_value(headers: dict[str, str], name: str) -> str:
    return headers.get(name.lower(), "")


def _disposition_part(value: str, pattern: re.Pattern) -> str:
    match = pattern.search(value or "")
    if not match:
        return ""
    return _decode(match.group(1) if match.group(1) is not None else match.group(2)).strip()


def _safe_ext(filename: str) -> str:
    """只保留扩展名，且必须是我们认识的形状（`.zip` / `.json`），其余按 `.bin`。"""
    match = _EXT.search(str(filename or "").strip())
    if not match:
        return ".bin"
    ext = match.group(1).lower()
    return ext if ext in {".zip", ".json"} else ".bin"


class _Part:
    """一个 part 的落点：表单字段进内存，文件进磁盘。"""

    def __init__(self, dest_dir: Path):
        self.dest_dir = dest_dir
        self.name = ""
        self.filename = ""
        self.headers: dict[str, str] = {}
        self.header_field = ""
        self.header_value = bytearray()
        self.buffer = bytearray()
        self.handle = None
        self.file: Optional[Path] = None
        self.size = 0
        self.is_file = False

    def begin(self) -> None:
        self.name = ""
        self.filename = ""
        self.headers = {}
        self.header_field = ""
        self.header_value = bytearray()
        self.buffer = bytearray()
        self.handle = None
        self.file = None
        self.size = 0
        self.is_file = False

    def add_header(self, data: Any, start: int, end: int) -> None:
        self.header_value += bytes(data[start:end])

    def end_header(self) -> None:
        if self.header_field:
            self.headers[self.header_field.lower()] = _decode(self.header_value).strip()
        self.header_field = ""
        self.header_value = bytearray()

    def open(self) -> None:
        disposition = _header_value(self.headers, "content-disposition")
        self.name = _disposition_part(disposition, _CD_NAME)
        self.filename = _disposition_part(disposition, _CD_FILE)
        self.is_file = bool(self.filename)
        if not self.is_file:
            return
        self.dest_dir.mkdir(parents=True, exist_ok=True)
        self.file = self.dest_dir / f"{uuid.uuid4().hex[:16]}{_safe_ext(self.filename)}"
        self.handle = open(self.file, "wb")

    def write(self, data: Any, start: int, end: int) -> None:
        chunk = bytes(data[start:end])
        if not self.is_file:
            if len(self.buffer) + len(chunk) > MAX_FIELD_BYTES:
                raise UploadError("表单字段过大", 413)
            self.buffer += chunk
            return
        self.buffer += chunk
        self.size += len(chunk)

    @property
    def pending(self) -> int:
        return len(self.buffer)

    def flush(self) -> None:
        if not self.buffer:
            return
        # 只有文件 part 有句柄；表单字段必须把字节留到 part_end 才能读出来
        # （早期版本在这里无条件清空 buffer，字段全变成空串）。
        if self.handle is None:
            return
        self.handle.write(bytes(self.buffer))
        self.buffer = bytearray()

    def close(self) -> None:
        self.flush()
        if self.handle is not None:
            try:
                self.handle.close()
            finally:
                self.handle = None

    def discard(self) -> None:
        try:
            if self.handle is not None:
                self.handle.close()
        except OSError:
            pass
        self.handle = None
        if self.file is not None:
            try:
                self.file.unlink(missing_ok=True)
            except OSError:
                pass        # 删不掉就留着：一个孤儿临时包比「整批上传失败」便宜


class _Receiver:
    """一次请求的收件状态：分 part 缓冲、按批落盘、累计字节。"""

    def __init__(self, dest_dir: Path, max_bytes: int):
        self.dest_dir = Path(dest_dir)
        self.max_bytes = int(max_bytes or 0)
        self.body = 0
        self.parts = 0
        self.current: Optional[_Part] = None
        self.files: list[dict] = []
        self.fields: dict[str, str] = {}

    def callbacks(self) -> dict:
        return {
            "on_part_begin": self.part_begin,
            "on_header_field": self.header_field,
            "on_header_value": self.header_value,
            "on_header_end": self.header_end,
            "on_headers_finished": self.headers_done,
            "on_part_data": self.part_data,
            "on_part_end": self.part_end,
        }

    def part_begin(self) -> None:
        self.parts += 1
        if self.parts > MAX_PARTS:
            raise UploadError("表单分片过多", 413)
        self.current = _Part(self.dest_dir)

    def header_field(self, data: Any, start: int, end: int) -> None:
        if self.current is not None:
            self.current.header_field += _decode(bytes(data[start:end])).strip()

    def header_value(self, data: Any, start: int, end: int) -> None:
        if self.current is not None:
            self.current.add_header(data, start, end)

    def header_end(self) -> None:
        if self.current is not None:
            self.current.end_header()

    def headers_done(self) -> None:
        if self.current is not None:
            self.current.open()

    def part_data(self, data: Any, start: int, end: int) -> None:
        if self.current is not None:
            self.current.write(data, start, end)

    def part_end(self) -> None:
        part = self.current
        self.current = None
        if part is None:
            return
        part.close()
        if part.is_file:
            if part.file is None or part.size <= 0:
                part.discard()
                raise UploadError("空文件：%s" % (part.filename or "未命名"), 400)
            self.files.append({
                "field": part.name,
                "filename": part.filename,
                "path": part.file,
                "size": part.size,
            })
        else:
            self.fields[part.name] = _decode(part.buffer).strip()

    def flush(self) -> None:
        if self.current is not None:
            self.current.flush()

    def close(self) -> None:
        if self.current is not None:
            self.current.close()

    def discard(self) -> None:
        if self.current is not None:
            self.current.discard()
            self.current = None
        for item in self.files:
            try:
                Path(item["path"]).unlink(missing_ok=True)
            except OSError:
                pass

    @property
    def pending(self) -> int:
        return self.current.pending if self.current is not None else 0


def _boundary(request) -> bytes:
    ctype = str(request.headers.get("content-type") or "")
    if "multipart/form-data" not in ctype.lower():
        raise UploadError("请求必须是 multipart/form-data", 400)
    marker = "boundary="
    lower = ctype.lower()
    index = lower.find(marker)
    if index < 0:
        raise UploadError("缺少 multipart boundary", 400)
    value = ctype[index + len(marker):].split(";", 1)[0].strip()
    if value.startswith('"') and value.endswith('"'):
        value = value[1:-1]
    if not value:
        raise UploadError("缺少 multipart boundary", 400)
    return value.encode("utf-8")


async def receive(request, dest_dir: Path, *, max_bytes: int,
                  on_page: Optional[Callable[[int, int], None]] = None) -> dict:
    """收一次上传，返回 `{"fields": {...}, "files": [{field, filename, path, size}]}`。

    `on_page(done, total)` 每收一块回调一次（路由用它更新任务进度）；`total` 取
    `Content-Length`，拿不到给 0 —— 前端据此显示「已收 2.1GB」而不是编一个百分比。
    """
    boundary = _boundary(request)
    try:
        declared = int(request.headers.get("content-length") or 0)
    except ValueError:
        declared = 0
    if max_bytes and declared and declared > max_bytes:
        raise UploadError(
            "文件超过 %d MB 上限（本次 %.1f MB）；分批导入或调大 SIMPLE_IMPORT_MAX_MB"
            % (max_bytes // 1024 ** 2, declared / 1024 ** 2), 413)

    receiver = _Receiver(Path(dest_dir), max_bytes)
    # 0 = 不设上限：解析器的 max_size 收 inf，别拿 0 去卡死所有分片
    parser = MultipartParser(boundary, receiver.callbacks(),
                             max_size=max_bytes if max_bytes > 0 else float("inf"))
    try:
        async for chunk in request.stream():
            if not chunk:
                continue
            try:
                parser.write(chunk)
            except UploadError:
                raise
            except MultipartParseError as err:
                # 解析器自己的 max_size 也是 413 口径：说清楚上限，别让用户猜
                text = str(err)
                if "maximum" in text.lower() or "size" in text.lower():
                    raise UploadError("上传超过 %d MB 上限" % (max_bytes // 1024 ** 2)
                                      if max_bytes else "上传体积超限", 413) from err
                raise UploadError("表单解析失败：%s" % text, 400) from err
            receiver.body += len(chunk)
            if max_bytes and receiver.body > max_bytes:
                raise UploadError("上传超过 %d MB 上限" % (max_bytes // 1024 ** 2), 413)
            if receiver.pending >= FLUSH_BYTES:
                await run_in_threadpool(receiver.flush)
            if on_page is not None:
                on_page(receiver.body, declared)
        parser.finalize()
        await run_in_threadpool(receiver.close)
    except BaseException:
        await run_in_threadpool(receiver.discard)
        raise

    if not receiver.files and not receiver.fields:
        raise UploadError("没有收到文件", 400)
    return {"fields": receiver.fields, "files": receiver.files, "bytes": receiver.body}


def cleanup(paths: list[Path]) -> None:
    """收件成功后仍失败（比如校验没过）：把已经落盘的包删掉，不留垃圾。"""
    for path in paths:
        try:
            Path(path).unlink(missing_ok=True)
        except OSError:
            pass


def ensure_dir(path: Path) -> Path:
    path = Path(path)
    path.mkdir(parents=True, exist_ok=True)
    return path


def free_bytes(path: Path) -> int:
    """目标盘余量：收件前先问一句，比收满再报错友好。"""
    try:
        return shutil.disk_usage(str(path)).free
    except OSError:
        return 0


__all__ = ["UploadError", "receive", "cleanup", "ensure_dir", "free_bytes", "FLUSH_BYTES"]
