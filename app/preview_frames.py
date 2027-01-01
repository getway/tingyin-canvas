# -*- coding: utf-8 -*-
"""生成过程预览帧：把 ComfyUI 采样途中的画面捞出来，落到 data/previews/gen。

为什么需要这一层：
  一条 H3 视频要跑几分钟，采样到第几步、画面长成什么样，用户全看不见——只有一条
  百分比。ComfyUI 其实在采样过程中就把 latent 解成小图往 `/ws` 推了（
  BinaryEventTypes.PREVIEW_IMAGE），只是没有 prompt_id 字段，得靠事件流的上下文
  认领（progress_hub 负责）。这里只管「一帧字节 → 一个文件」。

两种报文格式都得吃（按图片魔数定位，不猜版本）：
  * 老格式：uint32(BE) 事件类型 + PNG bytes
  * 新格式：uint32(BE) 事件类型 + 4 字节 mime 标记（'JPEG' / 'PNG '）+ 图片 bytes
  两种的图片本体都紧跟在 4~8 字节的头之后，找 `\\x89PNG` / `\\xff\\xd8\\xff` /
  `RIFF....WEBP` 就是本体起点。
新版 ComfyUI（2026-12 起）只在客户端协商了 `supports_preview_metadata` 时推预览，
且事件类型为 4：uint32(BE) 类型 + uint32(BE) 元数据长度 + JSON 元数据 + 图片本体。
元数据里直接带 prompt_id（比按「当前在跑谁」认领更准），所以两种格式都要认。

工程约束：
  * 写盘一律 tmp + os.replace（R2）：前端随时可能在读同一个路径，不能读到半张图；
  * 节流：采样每步都可能推帧，同一条 prompt 最快 MIN_GAP 秒落一帧，否则磁盘被
    一张几十 KB 的图灌满（一小时能写几百 MB）；
  * 预览是**可丢的装饰**：任何异常都吞掉，绝不反向影响生成链路。
"""
from __future__ import annotations

import json
import os
import struct
import threading
import time
from pathlib import Path
from typing import Optional

from . import config, proxy_env

# 落盘子目录：不跟 media.preview_path 的缩略图缓存混在一起（那是 {key}.webp）
SUBDIR = "gen"
# 同一条 prompt 的落盘间隔下限（秒）
MIN_GAP = 0.25
# 预览图不该超过这个体积；超了说明拿到的不是预览图（或解到头了），丢掉。
# 动图（每步一段 24 帧短视频）比单帧大一个量级，4096 那档不够用。
MAX_BYTES = 8 * 1024 * 1024
# 任务收尾后再留多久回收这一单的帧（秒）。收尾那次轮询还要读最后一帧，
# 立刻删会让卡片在切成品前闪一下占位；留一会儿既不挡轮询也不留垃圾。
# SIMPLE_PREVIEW_GRACE 可覆盖（0 = 收尾即删）。
DROP_GRACE = 60.0
# 启动清扫只碰「比这更旧」的帧（秒）：重启前后可能还有任务在出帧。
SWEEP_AGE = 6 * 3600.0
# 图片魔数一定在前这么多字节里：两种报文头部合计最多 8 字节，留足冗余
_HEAD_BYTES = 96
_MAGICS = ((b"\x89PNG\r\n\x1a\n", "png"), (b"\xff\xd8\xff", "jpg"))

_LOCK = threading.Lock()
# prompt_id -> 上次落盘时间戳
_LAST: dict[str, float] = {}
# prompt_id -> {"seq": 递增帧号, "ext": 扩展名, "ts": 落盘时间}
_STATE: dict[str, dict] = {}
# 预览来源的优先级：同一条任务一旦有过更「好看」的帧，低优先级的就别再覆盖它。
# 三条通道是并行的（核心预览广播、采样覆盖节点、解码后的成品帧），混着落盘会让
# 卡片一糊一清地闪；这里按来源排序，只让最高那一档说了算。
_PRIORITY = {"auto": 1, "binary": 1, "kj": 2, "final": 3}
# 高档通道哑了多久之后让低档接手（秒）。解码器配错模型族时，覆盖节点可能前几步
# 出图、后面每步抛异常；不设这条，画面会冻在最后一张好帧上，比糊帧更让人以为卡死。
OWNER_GRACE = 15.0
# prompt_id -> 当前帧的来源优先级
_OWNER: dict[str, int] = {}


def root() -> Path:
    """预览帧目录（不存在就建）。"""
    target = Path(config.PREVIEW_DIR) / SUBDIR
    target.mkdir(parents=True, exist_ok=True)
    return target


# 新版带元数据的预览帧：4 = BinaryEventTypes.PREVIEW_IMAGE_WITH_METADATA
_WIRE_META = 4


def meta_of(payload: bytes) -> dict:
    """带元数据的预览帧里那段 JSON（prompt_id / node_id / image_type）。

    布局：uint32(BE) 事件类型(=4) + uint32(BE) 元数据长度 + JSON + 图片本体。
    不是这种格式 / 长度不合理就返回空字典，调用方退回老路径。
    """
    if not payload or len(payload) < 8:
        return {}
    if struct.unpack(">I", payload[:4])[0] != _WIRE_META:
        return {}
    size = struct.unpack(">I", payload[4:8])[0]
    if size <= 0 or size > 65536 or 8 + size > len(payload):
        return {}
    try:
        data = json.loads(payload[8:8 + size].decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def strip_header(payload: bytes) -> Optional[tuple[bytes, str]]:
    """从 WS 二进制帧里切出图片本体，返回 (bytes, 扩展名)；不是图片返回 None。

    不按「前 4 字节事件类型 + 固定偏移」硬解：老版本发 PNG、新版本前面多 4 字节
    mime 标记，有的后端还会发 JPEG。找魔数最省事，也最能兼容。
    带元数据的帧先剥掉元数据再找魔数（元数据 JSON 轻松上百字节，不能靠固定偏移）。
    """
    if not payload or len(payload) < 16:
        return None
    body = payload
    if meta_of(payload):
        size = struct.unpack(">I", payload[4:8])[0]
        body = payload[8 + size:]
    head = body[:_HEAD_BYTES]
    for magic, ext in _MAGICS:
        at = head.find(magic)
        if at >= 0:
            data = body[at:]
            return (data, ext) if len(data) > 128 else None
    # WebP：RIFF????WEBP，两端都要对上才算
    at = head.find(b"RIFF")
    if at >= 0 and body[at + 8:at + 12] == b"WEBP":
        data = body[at:]
        return (data, "webp") if len(data) > 128 else None
    # mp4/mov：`....ftyp` 在偏移 4。采样预览的动图路径（NVENC 可用时执行端就编成它），
    # 只有 box 头，没有图片魔数可找。
    if body[4:8] == b"ftyp":
        return (body, "mp4") if len(body) > 512 else None
    return None


def _target_of(prompt_id: str, ext: str) -> Path:
    return root() / f"{prompt_id}.{ext}"


def save(prompt_id: str, data: bytes, ext: str, source: str = "auto") -> bool:
    """落一帧（带节流与来源优先级）。返回 True 表示真的写了新文件。

    `source` 只影响「谁有资格覆盖谁」：核心预览（binary）糊，采样覆盖节点的帧（kj）
    是真彩色，解码后的成品（final）最准。已经有过高档帧的任务不再收低档帧，
    否则同一张卡片会在两种画质之间来回跳。
    """
    prompt_id = str(prompt_id or "")
    if not prompt_id or not data or len(data) > MAX_BYTES:
        return False
    rank = _PRIORITY.get(str(source or "auto"), 1)
    now = time.time()
    with _LOCK:
        owner = int(_OWNER.get(prompt_id) or 0)
        if rank < owner:
            # 高档通道还在出帧就不许盖；它停了 OWNER_GRACE 秒，就说明它哑了
            written = float((_STATE.get(prompt_id) or {}).get("ts") or 0.0)
            if now - written < OWNER_GRACE:
                return False
            _OWNER[prompt_id] = rank
        last = _LAST.get(prompt_id, 0.0)
        if now - last < MIN_GAP:
            return False
        _LAST[prompt_id] = now
    try:
        target = _target_of(prompt_id, ext)
        tmp = target.with_name(target.name + f".{os.getpid()}.tmp")
        tmp.write_bytes(data)
        os.replace(tmp, target)
    except Exception:  # noqa: BLE001 - 预览写不进去只是少一张图，不影响生成
        return False
    with _LOCK:
        state = _STATE.setdefault(prompt_id, {"seq": 0, "ext": ext, "ts": 0.0})
        state["seq"] = int(state.get("seq") or 0) + 1
        state["ext"] = ext
        state["ts"] = now
        _OWNER[prompt_id] = max(int(_OWNER.get(prompt_id) or 0), rank)
    # 扩展名从 png 变成 jpg 时，上一版的文件会变成读不到的孤儿，顺手清掉
    for other in ("png", "jpg", "webp", "mp4"):
        if other != ext:
            try:
                _target_of(prompt_id, other).unlink()
            except OSError:
                pass
    return True


def state_of(prompt_id: str) -> Optional[dict]:
    """当前这条任务落到第几帧（前端拿它做缓存破坏的版本号）。"""
    with _LOCK:
        state = _STATE.get(str(prompt_id or ""))
        return dict(state) if state else None


def path_of(prompt_id: str) -> Optional[Path]:
    """已落盘的预览图路径；没有就 None。"""
    state = state_of(prompt_id)
    if not state:
        return None
    target = _target_of(str(prompt_id), str(state.get("ext") or "png"))
    return target if target.is_file() else None


def drop(prompt_id: str) -> None:
    """任务收尾后清掉内存记录与文件（TTL 过期时由 progress_hub 调）。"""
    prompt_id = str(prompt_id or "")
    with _LOCK:
        _STATE.pop(prompt_id, None)
        _LAST.pop(prompt_id, None)
        _OWNER.pop(prompt_id, None)
    for ext in ("png", "jpg", "webp", "mp4"):
        try:
            _target_of(prompt_id, ext).unlink()
        except OSError:
            pass


def grace_seconds() -> float:
    """收尾后保留时长；SIMPLE_PREVIEW_GRACE 覆盖，非法值退回默认。"""
    raw = str(os.environ.get("SIMPLE_PREVIEW_GRACE") or "").strip()
    if not raw:
        return DROP_GRACE
    try:
        return max(0.0, float(raw))
    except ValueError:
        return DROP_GRACE


def schedule_drop(prompt_id: str, grace: Optional[float] = None) -> None:
    """任务一收尾就排一次回收（延迟 grace 秒）。

    为什么不在收尾瞬间删：`routes_gen._carry_preview` 在成功分支还要读最后一帧，
    前端也常在这一刻才轮到下一次轮询。等过去以后这单不会再有新帧，文件就成了
    只有磁盘看得见的垃圾——每单一个全尺寸 PNG（实测 1.1MB），不清就只增不减。
    """
    prompt_id = str(prompt_id or "")
    if not prompt_id:
        return
    delay = grace_seconds() if grace is None else max(0.0, float(grace))
    with _LOCK:
        since = float((_STATE.get(prompt_id) or {}).get("ts") or 0.0)
    timer = threading.Timer(delay, _drop_if_stale, args=(prompt_id, since))
    timer.daemon = True
    timer.start()


def _drop_if_stale(prompt_id: str, since: float) -> None:
    """宽限期到点：这单期间没再落新帧才删（还在跑就留给下一轮收尾）。"""
    with _LOCK:
        state = _STATE.get(prompt_id)
        if state and float(state.get("ts") or 0.0) > since:
            return
    drop(prompt_id)


def sweep(max_age: float = SWEEP_AGE) -> int:
    """按 mtime 收掉陈旧帧，返回删除数量。启动时跑一次。

    内存表只活在进程里，重启后 `_STATE` 是空的：上一轮遗留的帧再没有谁去 drop，
    只能按文件时间收。写盘残留的 `.tmp`（进程被杀在 os.replace 之前）一并清掉。
    """
    target = Path(config.PREVIEW_DIR) / SUBDIR
    if not target.is_dir():
        return 0
    cutoff = time.time() - max(0.0, float(max_age))
    removed = 0
    for path in target.iterdir():
        try:
            if not path.is_file():
                continue
            if path.name.endswith(".tmp") or path.stat().st_mtime < cutoff:
                path.unlink()
                removed += 1
        except OSError:          # noqa: PERF203 - 单个文件删不掉不该中断整批
            continue
    return removed



def fetch_view(base: str, headers: dict, item: dict, timeout: float = 3.0) -> Optional[bytes]:
    """把 `executed` 事件里那条 temp 预览图拉回来（PreviewImage 节点的输出）。

    采样预览走二进制帧，但工作流里挂了 PreviewImage 时，那张图只出现在
    `executed` 事件的 output.images 里（type=temp），得自己回 `/view` 取。
    """
    filename = str(item.get("filename") or "")
    if not filename or "/" in filename or "\\" in filename or ".." in filename:
        return None
    url = str(base or "").rstrip("/") + "/view"
    if not url.startswith(("http://", "https://")):
        return None
    try:
        import httpx

        with httpx.Client(timeout=timeout, headers=headers or None,
                          **proxy_env.httpx_kwargs(url)) as client:
            response = client.get(url, params={
                "filename": filename,
                "type": str(item.get("type") or "temp"),
                "subfolder": str(item.get("subfolder") or ""),
            })
        if response.status_code != 200 or not response.content:
            return None
        if len(response.content) > MAX_BYTES:
            return None
        return response.content
    except Exception:  # noqa: BLE001 - 拉不到就是少一帧，不上抛
        return None


def reset_for_tests() -> None:
    """清空内存表（测试用；文件由 data 目录负责回收）。"""
    with _LOCK:
        _STATE.clear()
        _LAST.clear()
        _OWNER.clear()


def stats() -> dict:
    with _LOCK:
        return {"frames": len(_STATE), "dir": str(Path(config.PREVIEW_DIR) / SUBDIR)}
