# -*- coding: utf-8 -*-
"""画布存储：JSON 文件 + 备份 + 回收站 + 命名版本。

设计原则与旧项目保持一致（便于导入旧画布）：
  data/canvases/<id>.json  一条画布一个文件
  顶层字段：id/title/icon/kind/project/owner/color/pinned/created_at/updated_at/
            nodes/connections/viewport/logs/settings
  deleted_at 存在即回收站，30 天后清理。

两级历史，别混用：
  _backups/   自动备份，每次写入前留一份，只保留最近 30 份 —— 用来「撤销手滑」。
  _versions/  命名版本，手动打点，永久保留 —— 用来「三个月后回到这一版」。
              每个版本带 units 指纹（每段提示词的短哈希），方便判断「哪几段的词变了」。
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shutil
import threading
import time
import traceback
import uuid
from pathlib import Path
from typing import Any, Iterable

from fastapi import HTTPException

from . import canvas_graph, canvas_index, config

log = logging.getLogger("storyboard.canvas")

LOCK = threading.RLock()
TRASH_RETENTION_MS = 30 * 24 * 3600 * 1000
MAX_BACKUPS = 30
MAX_VERSIONS = 100
# 画布文档信封：只在导入导出时出现，落盘前一律剥掉
ENVELOPE_KEYS = ("canvas", "format", "version", "exported_at", "generator",
                 "assets", "nodeTypes")


def now_ms() -> int:
    return int(time.time() * 1000)


def _clean_id(canvas_id: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9_-]", "", str(canvas_id or ""))
    if not cleaned:
        raise HTTPException(status_code=400, detail="无效的画布 ID")
    return cleaned


def canvas_path(canvas_id: str):
    return config.CANVAS_DIR / f"{_clean_id(canvas_id)}.json"


def normalize_kind(kind: str = "classic") -> str:
    value = str(kind or "").strip().lower()
    return value if value in config.CANVAS_KINDS else "classic"


def _atomic_write(path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    # tmp 名必须唯一：固定 ".tmp" 时两个并发写会抢同一个临时文件，
    # os.replace 撞上就是 WinError 5「拒绝访问」（前端多标签保存时实测过）
    tmp = path.with_suffix(path.suffix + f".{uuid.uuid4().hex[:8]}.tmp")
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(data, handle, ensure_ascii=False, indent=2)
        # 必须先落盘再换名：只 os.replace 不 fsync，掉电/崩溃后 NTFS 上会留下
        # 一个「名字对、内容全是 0」的文件 —— 画布看起来还在，打开却读不出来。
        handle.flush()
        os.fsync(handle.fileno())
    for attempt in range(3):
        try:
            os.replace(tmp, path)
            _fsync_dir(path.parent)
            return
        except PermissionError:
            # 目标被其他进程占着（杀毒/编辑器/并发保存）：等一下再来
            if attempt == 2:
                try:
                    os.remove(tmp)
                except OSError as exc:
                    # 临时文件留着不影响正确性，但要把原因记下来，别掩盖真正的 PermissionError
                    log.warning("临时文件清理失败：%s（%s）", tmp.name, exc)
                raise
            time.sleep(0.12 * (attempt + 1))


def _fsync_dir(directory) -> None:
    """让「换名」本身也落盘（POSIX 需要，Windows 打不开目录就跳过）。"""
    try:
        fd = os.open(str(directory), os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def _audit(action: str, path) -> None:
    """画布文件的增删留痕，写 data/logs/canvas-io.log。

    2026-11-19 出过一次「一批画布文件消失，只剩 _backups」的事故：删的时候没留
    任何痕迹，只能靠翻备份时间戳反推。这里记下 pid 与调用栈，下次直接定位到
    是哪个进程、哪条路径动的手。出错一律吞掉——审计不能反过来影响业务。
    """
    try:
        target = path if isinstance(path, Path) else Path(str(path))
        if target.suffix != ".json" or target.parent.resolve() != config.CANVAS_DIR.resolve():
            return
        config.LOG_DIR.mkdir(parents=True, exist_ok=True)
        stack = "".join(traceback.format_stack(limit=8)[:-1])
        with open(config.LOG_DIR / "canvas-io.log", "a", encoding="utf-8") as handle:
            handle.write(
                f"{time.strftime('%Y-%m-%d %H:%M:%S')} pid={os.getpid()} {action} {target.name}\n{stack}\n"
            )
    except BaseException:
        pass


def _backup(path) -> None:
    """写入前留一份。清理旧备份失败时**不再新增**，避免备份目录失控。

    这里的 except 必须接 BaseException：沙箱/安全钩子拦删除时抛的是
    SystemExit（不是 Exception 子类），只捕 OSError 会让整个保存请求 500。
    """
    if not path.is_file():
        return
    try:
        config.BACKUP_DIR.mkdir(parents=True, exist_ok=True)
        backups = sorted(config.BACKUP_DIR.glob(f"{path.stem}_*.json"),
                         key=lambda p: p.stat().st_mtime)
    except OSError:
        return
    if len(backups) >= MAX_BACKUPS:
        removed = 0
        for old in backups[: len(backups) - MAX_BACKUPS + 1]:
            if _safe_unlink(old):
                removed += 1
        if not removed:
            return                     # 一份都清不掉就放弃本次备份，别堆到几千份
    stamp = time.strftime("%Y%m%d-%H%M%S")
    target = config.BACKUP_DIR / f"{path.stem}_{stamp}_{uuid.uuid4().hex[:6]}.json"
    try:
        shutil.copyfile(path, target)
        _audit("backup", path)
    except OSError as exc:
        # 备份失败不阻断保存，但要留痕：磁盘满/权限问题否则完全无感
        log.warning("画布备份写入失败：%s（%s）", target.name, exc)


def _safe_unlink(path) -> bool:
    """删文件，失败返回 False。

    必须接 BaseException：宿主注入的安全钩子拦删除时抛 SystemExit，
    只捕 OSError 会让整个请求 500——`DELETE …/purge` 和
    画布保存反复 500 都是这么来的。
    """
    try:
        path.unlink()
        _audit("unlink", path)
        return True
    except BaseException:              # noqa: BLE001
        return False


def _blank_fields() -> dict:
    """空白画布的公共字段。每次调用返回全新对象：
    列表与嵌套字典不能提到模块级当常量，否则两台画布会共用同一个 list。"""
    return {
        "owner": "",
        "color": "",
        "pinned": False,
        "nodes": [],
        "connections": [],
        "logs": [],
        # h3Tidy：基线载入时对没标过的画布自动 tidyLayout（旧画布首次整理）。
        # 本机新建的画布从出生就标上——用户摆好的布局刷新时不许被当旧画布重排
        # （2026-12-18 QA P1）；导入的旧画布不走这里，整理行为不变。
        "settings": {"h3Tidy": True},
        "viewport": {"x": 0, "y": 0, "s": 1},
    }


def new_canvas(title: str = "未命名画布", icon: str = "🧩", kind: str = "h3",
               project: str = "", board_x=None, board_y=None) -> dict:
    stamp = now_ms()
    canvas = _blank_fields()
    canvas.update(
        id=uuid.uuid4().hex,
        title=(title or "未命名画布")[:80],
        icon=(icon or "🎬")[:32],
        kind=normalize_kind(kind),
        project=str(project or "").strip()[:80],
        created_at=stamp,
        updated_at=stamp,
    )
    # 管理页墙面上的坐标：调用方没给就不写这两个键，保持旧画布的干净结构
    spot = {"board_x": board_x, "board_y": board_y}
    canvas.update({axis: float(value) for axis, value in spot.items() if value is not None})
    save_canvas(canvas)
    return canvas


def save_canvas(canvas: dict) -> dict:
    canvas["updated_at"] = now_ms()
    path = canvas_path(canvas["id"])
    with LOCK:
        _backup(path)
        _atomic_write(path, canvas)
    return canvas


def load_canvas(canvas_id: str) -> dict:
    path = canvas_path(canvas_id)
    if not path.is_file():
        raise HTTPException(status_code=404, detail="没有找到这台画布")
    try:
        with open(path, "r", encoding="utf-8") as handle:
            canvas = json.load(handle)
    except (OSError, json.JSONDecodeError) as exc:
        raise HTTPException(status_code=500, detail=f"画布文件损坏：{exc}") from exc
    if canvas.get("deleted_at"):
        raise HTTPException(status_code=404, detail="这台画布在回收站里，请先恢复再打开")
    return canvas


def load_canvas_any(canvas_id: str) -> dict:
    path = canvas_path(canvas_id)
    if not path.is_file():
        raise HTTPException(status_code=404, detail="没有找到这台画布")
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle)


def normalize_cover_position(value: Any) -> str:
    """封面取景位置：CSS object-position 的「x% y%」，空串表示居中。

    卡片封面是 16:9 + object-fit:cover，用户可以在「换封面」里拖动选显示区域；
    存的是百分比而不是像素，换卡片宽度、换设备都还落在同一块画面上。
    旧画布没有这个字段 → 空串 → CSS 默认 50% 50%，行为跟以前一致。
    """
    text = str(value or "").strip()
    if not text:
        return ""
    m = re.fullmatch(r"(\d{1,3}(?:\.\d+)?)\s*%\s+(\d{1,3}(?:\.\d+)?)\s*%", text)
    if not m:
        return ""
    try:
        x, y = float(m.group(1)), float(m.group(2))
    except ValueError:
        return ""
    if not (0 <= x <= 100 and 0 <= y <= 100):
        return ""
    return f"{x:g}% {y:g}%"


def record(canvas: dict) -> dict:
    nodes = canvas.get("nodes") or []
    # 手动封面优先；没设过才从节点推导（自动封面会跟着画布内容变，用户改的不能被覆盖）
    cover = str(canvas.get("cover") or "").strip()
    if not cover:
        try:
            cover = canvas_cover(nodes)
        except Exception:  # noqa: BLE001  一张坏节点不能把整个画布列表打成 500
            cover = ""
    return {
        "id": canvas.get("id"),
        "title": canvas.get("title") or "未命名画布",
        "icon": canvas.get("icon") or "🎬",
        "kind": normalize_kind(canvas.get("kind")),
        "owner": str(canvas.get("owner") or "")[:40],
        "color": str(canvas.get("color") or ""),
        "pinned": bool(canvas.get("pinned")),
        "project": str(canvas.get("project") or ""),
        "board_x": canvas.get("board_x"),
        "board_y": canvas.get("board_y"),
        "created_at": canvas.get("created_at", 0),
        "updated_at": canvas.get("updated_at", 0),
        "deleted_at": canvas.get("deleted_at", 0),
        "node_count": len(nodes),
        "connection_count": len(canvas.get("connections") or []),
        "cover": cover,
        "cover_position": normalize_cover_position(canvas.get("cover_position")),
        "shots": sum(1 for node in nodes if isinstance(node, dict) and node.get("type") == "minimax"),
    }


def media_url(item: Any) -> str:
    """一条媒体引用可能是 {url,...}，也可能是导入画布里遗留的裸字符串。"""
    if isinstance(item, str):
        return item
    if isinstance(item, dict):
        return str(item.get("url") or item.get("path") or item.get("src") or "")
    return ""


def canvas_cover(nodes: Iterable[Any]) -> str:
    """列表卡片封面：优先取视频结果，其次图片素材。"""
    for node in nodes or []:
        if not isinstance(node, dict):
            continue
        for seg in node.get("segments") or []:
            if not isinstance(seg, dict):
                continue
            url = media_url(seg.get("result"))
            if url:
                return url
            for item in seg.get("results") or []:
                url = media_url(item)
                if url:
                    return url
    for node in nodes or []:
        if not isinstance(node, dict):
            continue
        for item in (node.get("images") or []):
            url = media_url(item)
            if url and (not isinstance(item, dict) or item.get("kind") != "audio"):
                return url
    return ""


def iter_canvases(include_deleted: bool = False) -> list[dict]:
    cleanup_trash()
    result: list[dict] = []
    if not config.CANVAS_DIR.is_dir():
        return result
    for path in config.CANVAS_DIR.glob("*.json"):
        if path.name.startswith(("_", ".")):
            continue
        try:
            with open(path, "r", encoding="utf-8") as handle:
                data = json.load(handle)
        except (OSError, json.JSONDecodeError):
            continue
        if bool(data.get("deleted_at")) != include_deleted:
            continue
        result.append(data)
    return result


def list_canvases(kind: str = "", project: str = ""):
    """列表：读索引摘要，不再每次请求都把全部画布文件解析一遍（见 canvas_index）。"""
    cleanup_trash()
    wanted_kind = normalize_kind(kind) if kind else ""
    wanted_project = str(project or "").strip()
    records = canvas_index.records(record, include_deleted=False)
    if wanted_kind:
        records = [item for item in records if item["kind"] == wanted_kind]
    if wanted_project:
        records = [item for item in records if item["project"] == wanted_project]
    deduped = {}
    for item in records:
        current = deduped.get(item["id"])
        if current is None or int(item["updated_at"] or 0) > int(current["updated_at"] or 0):
            deduped[item["id"]] = item
    return sorted(deduped.values(), key=lambda item: (
        0 if item["pinned"] else 1,
        -int(item["updated_at"] or item["created_at"] or 0),
    ))


def list_projects() -> list[dict]:
    buckets: dict[str, dict] = {}
    for item in list_canvases():
        key = item["project"] or ""
        bucket = buckets.setdefault(key, {"id": key, "name": key or "未分组", "canvas_count": 0, "updated_at": 0})
        bucket["canvas_count"] += 1
        bucket["updated_at"] = max(bucket["updated_at"], int(item["updated_at"] or 0))
    return sorted(buckets.values(), key=lambda item: (item["name"] == "未分组", -item["updated_at"]))


def list_deleted(kind: str = ""):
    cleanup_trash()
    records = canvas_index.records(record, include_deleted=True)
    if kind:
        wanted = normalize_kind(kind)
        records = [item for item in records if item["kind"] == wanted]
    return sorted(records, key=lambda item: item["deleted_at"], reverse=True)


def corrupt_canvases() -> list[dict]:
    """读不出 JSON 的画布文件（列表里看不到它们，但文件还在盘上）。"""
    return canvas_index.corrupt(record)


def _is_canvas_doc(data) -> bool:
    return isinstance(data, dict) and isinstance(data.get("nodes"), list)


def _newest_valid_backup(path):
    """`_backups` 里最新的一份**读得出来**的备份；一份都没有就返回 None。"""
    try:
        backups = sorted(config.BACKUP_DIR.glob(f"{path.stem}_*.json"),
                         key=lambda item: item.stat().st_mtime, reverse=True)
    except OSError:
        return None
    for backup in backups:
        data = _safe_load(backup)
        if _is_canvas_doc(data):
            return data
    return None


def repair_canvas(canvas_id: str) -> dict:
    """从最近一份自动备份恢复一台**已损坏**的画布。

    只在当前文件读不出画布 JSON 时动手：好的画布不许被备份覆盖（409）。
    坏文件不删，改名留成 `_<id>.corrupt-<时间>.json`（下划线开头，列表与索引都不收），
    事后还能人工比对。
    """
    path = canvas_path(canvas_id)
    if not path.is_file():
        raise HTTPException(status_code=404, detail="没有这台画布的文件")
    if _is_canvas_doc(_safe_load(path)):
        raise HTTPException(status_code=409, detail="这台画布文件是好的，不需要修复")
    data = _newest_valid_backup(path)
    if data is None:
        raise HTTPException(status_code=409, detail="没有可用的备份：_backups 里找不到这台画布")
    data["id"] = path.stem
    stamp = time.strftime("%Y%m%d-%H%M%S")
    with LOCK:
        try:
            os.replace(path, path.with_name(f"_{path.stem}.corrupt-{stamp}.json"))
        except OSError as exc:
            raise HTTPException(status_code=500, detail=f"坏文件挪不走，无法修复：{exc}") from exc
    save_canvas(data)
    return data


def cleanup_trash() -> None:
    """回收站过期清理（30 天）。候选从索引摘要里挑，不再为了看一眼把全部画布解析一遍。"""
    cutoff = now_ms() - TRASH_RETENTION_MS
    if not config.CANVAS_DIR.is_dir():
        return
    for name, entry in canvas_index.entries(record).items():
        item = entry.get("record")
        if not isinstance(item, dict):
            continue
        deleted_at = int(item.get("deleted_at") or 0)
        if deleted_at and deleted_at < cutoff:
            _safe_unlink(config.CANVAS_DIR / name)


def duplicate_canvas(canvas_id: str, title: str = "") -> dict:
    source = load_canvas(canvas_id)
    clone = json.loads(json.dumps(source))
    clone["id"] = uuid.uuid4().hex
    base = str(source.get("title") or "未命名画布").strip()
    default_title = base + " 副本" if not base.endswith("副本") else base + " 2"
    clone["title"] = (str(title).strip() or default_title)[:80]
    clone["created_at"] = now_ms()
    clone.pop("deleted_at", None)
    try:
        clone["board_x"] = float(source.get("board_x") or 0) + 40
        clone["board_y"] = float(source.get("board_y") or 0) + 40
    except (TypeError, ValueError):
        pass
    save_canvas(clone)
    return clone


def _switch_trash(canvas_id: str, trashed: bool) -> dict:
    """把画布挪进/挪出回收站。已经是目标状态就直接返回，不产生多余写入。"""
    canvas = load_canvas_any(canvas_id)
    if trashed:
        if not canvas.get("deleted_at"):
            canvas["deleted_at"] = now_ms()
            save_canvas(canvas)
    elif canvas.get("deleted_at"):
        canvas.pop("deleted_at", None)
        save_canvas(canvas)
    return canvas


def soft_delete(canvas_id: str) -> dict:
    return _switch_trash(canvas_id, trashed=True)


def restore(canvas_id: str) -> dict:
    return _switch_trash(canvas_id, trashed=False)


def purge(canvas_id: str) -> None:
    path = canvas_path(canvas_id)
    if path.is_file():
        _safe_unlink(path)


def _file_size(path) -> int:
    try:
        return int(path.stat().st_size)
    except OSError:
        return 0


def _purge_artifacts(canvas_id: str) -> int:
    """删掉一台画布留下的**副本**：自动备份 + 命名版本。返回释放的字节数。

    为什么连备份一起清：`_backups` 只是「撤销手滑」的滚动副本（每次保存留一份、
    最多 30 份），本机 431MB 的备份占了整个画布目录的 96%；画布本身都彻底删了，
    这些副本没人会再去翻，留着只是让「一键清理」放不出空间。
    单台 `purge()` 不动它们 —— 那条是「删一块画布、盘上仍留着可手工捞回的副本」的
    老口径，不改（R2：谁都没要求扩大单台删除的破坏面）。
    """
    freed = 0
    stem = canvas_path(canvas_id).stem
    for path in config.BACKUP_DIR.glob(f"{stem}_*.json"):
        size = _file_size(path)
        if _safe_unlink(path):
            freed += size
    root = versions_root(canvas_id)
    if root.is_dir():
        for path in root.glob("*.json"):
            size = _file_size(path)
            if _safe_unlink(path):
                freed += size
        try:
            root.rmdir()                    # 空了就顺手收掉；还有别人的东西就留着
        except OSError:
            pass
    return freed


def purge_deleted(kind: str = "") -> dict:
    """一键清理回收站：把该 kind 下所有**已软删**的画布从磁盘移除。

    - 只清 `deleted_at` 有值的记录（`list_deleted` 的口径），列表里的画布一台不碰。
    - 逐台删而不是整目录清空：一台文件被占用/被钩子拦下，不影响其余的清掉，
      并且能如实回报「哪几台没删掉」，界面据此提示，而不是假装成功。
    - 画布文件删掉了才动它的备份与命名版本；删失败就整台留着，不删半截。
    - 文件已经不在了的记录算清理完成（索引下次同步会自动落掉它），不算失败。
    """
    purged, freed, failed = 0, 0, []
    for item in list_deleted(kind):
        canvas_id = str(item.get("id") or "")
        if not canvas_id:
            continue
        path = canvas_path(canvas_id)
        if path.is_file():
            size = _file_size(path)
            if not _safe_unlink(path):
                failed.append(canvas_id)
                continue
            freed += size
        freed += _purge_artifacts(canvas_id)
        purged += 1
    return {"purged": purged, "failed": failed, "freed": freed}


def update_meta(canvas_id: str, patch: dict) -> dict:
    canvas = load_canvas(canvas_id)
    if patch.get("title") is None and patch.get("name") is not None:
        patch = {**patch, "title": patch["name"]}   # name 是 title 的别名
    for key in ("title", "icon", "owner", "color", "project", "cover"):
        if patch.get(key) is not None:
            value = str(patch.get(key) or "").strip()
            if key == "cover":
                # 封面是素材 URL，比标题长；传空串 = 清掉自选封面，回到节点自动推导
                canvas[key] = value[:1000]
            else:
                canvas[key] = value[:80] if key in {"title", "project"} else value[:40]
    if patch.get("cover_position") is not None:
        canvas["cover_position"] = normalize_cover_position(patch["cover_position"])
    # 「恢复自动封面」把 cover 清空时，取景位置也得跟着清；否则下次自动封面
    # 还会套着上一次手动选的区域，看起来像内容被裁错了。
    if not str(canvas.get("cover") or "").strip():
        canvas.pop("cover_position", None)
    if patch.get("pinned") is not None:
        canvas["pinned"] = bool(patch["pinned"])
    if patch.get("kind") is not None:
        canvas["kind"] = normalize_kind(patch["kind"])
    if patch.get("board_x") is not None:
        canvas["board_x"] = float(patch["board_x"])
    if patch.get("board_y") is not None:
        canvas["board_y"] = float(patch["board_y"])
    with LOCK:
        _atomic_write(canvas_path(canvas_id), canvas)
    return canvas


def dedupe_node_ids(nodes: list) -> tuple[list, int]:
    """同一个节点 ID 只留第一次出现的那条，返回 (节点列表, 丢掉的条数)。

    前端对重复 ID 的取法不一致：`nodeById()` 是 `find()`（永远第一条），
    `renderNodes()` 是 `getElementById()` 复用同一个 DOM（被后一条覆盖）。
    两条同 ID 节点会让卡片和端口落在两个坐标上 —— 画布上表现为「只有端口、
    没有卡片，还牵着一根线」的断头（2026-11-22 实际出过一次）。这里按 find 的
    语义保留第一条：这样端口、卡片、下游解析全指同一个位置。
    丢数据不能静默，也不能 500 把前端卡死，所以由调用方记日志。
    """
    seen, kept, dropped = set(), [], 0
    for node in nodes:
        nid = node.get("id") if isinstance(node, dict) else None
        if nid and nid in seen:
            dropped += 1
            continue
        if nid:
            seen.add(nid)
        kept.append(node)
    return kept, dropped


def save_nodes(canvas_id: str, payload: dict) -> dict:
    canvas = load_canvas(canvas_id)
    current = int(canvas.get("updated_at") or 0)
    base = int(payload.get("base_updated_at") or 0)
    if base and current and base < current:
        raise HTTPException(status_code=409, detail={
            "message": "这台画布在别处被改过了，本次保存没有写进去，刷新后再改一次。",
            "canvas": canvas,
            "updated_at": current,
        })
    if payload.get("title"):
        canvas["title"] = str(payload["title"])[:80]
    if payload.get("icon"):
        canvas["icon"] = str(payload["icon"])[:32]
    if isinstance(payload.get("nodes"), list):
        nodes, dropped = dedupe_node_ids(payload["nodes"])
        if dropped:
            log.warning("画布 %s 的保存带了 %d 个重复节点 ID，已按首次出现去重",
                        canvas_id, dropped)
        canvas["nodes"] = nodes
    if isinstance(payload.get("connections"), list):
        canvas["connections"] = payload["connections"]
    if isinstance(payload.get("viewport"), dict) and payload["viewport"]:
        canvas["viewport"] = payload["viewport"]
    if isinstance(payload.get("logs"), list):
        canvas["logs"] = payload["logs"][-500:]
    if isinstance(payload.get("settings"), dict):
        canvas["settings"] = payload["settings"]
    # 图结构非法（环路/悬空/自连/重复连线 id）拒绝落盘，不靠前端打开清理
    try:
        canvas_graph.validate(canvas.get("nodes"), canvas.get("connections"))
    except canvas_graph.GraphError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    save_canvas(canvas)
    return canvas


def append_node(canvas_id: str, node: dict) -> dict:
    canvas = load_canvas(canvas_id)
    nodes = canvas.setdefault("nodes", [])
    if any(item.get("id") == node.get("id") for item in nodes if isinstance(item, dict)):
        raise HTTPException(status_code=409, detail="节点 ID 已存在")
    node.setdefault("w", 332)
    node.setdefault("h", 220)
    if not node.get("x") and not node.get("y"):
        xs = [float(item.get("x") or 0) + float(item.get("w") or 0) for item in nodes if isinstance(item, dict)]
        ys = [float(item.get("y") or 0) for item in nodes if isinstance(item, dict)]
        node["x"] = (max(xs) + 80) if xs else 0
        node["y"] = min(ys) if ys else 0
    nodes.append(node)
    save_canvas(canvas)
    return canvas


def append_connection(canvas_id: str, conn: dict) -> dict:
    """给已有画布补一条连线。导演台回填产物时用：新建节点 + 挂到某个 H3 节点。

    这里只做「两端都在、不连自己、不重复」三条校验——连线的语义（谁是谁的参考输入）
    属于前端渲染层，后端不猜。
    """
    canvas = load_canvas(canvas_id)
    nodes = canvas.setdefault("nodes", [])
    ids = {item.get("id") for item in nodes if isinstance(item, dict)}
    src, dst = conn.get("from"), conn.get("to")
    if not src or not dst:
        raise HTTPException(status_code=400, detail="连线缺少 from / to")
    if src not in ids or dst not in ids:
        raise HTTPException(status_code=400, detail="连线两端的节点必须都已存在")
    if src == dst:
        raise HTTPException(status_code=400, detail="不能连到自己")
    conns = canvas.setdefault("connections", [])
    for item in conns:
        if isinstance(item, dict) and item.get("from") == src and item.get("to") == dst:
            return canvas          # 幂等：重复点回填不该长出两条平行线
    conn = dict(conn)
    conn.setdefault("id", f"c_{uuid.uuid4().hex[:10]}")
    try:
        canvas_graph.validate(nodes, conns + [conn])
    except canvas_graph.GraphError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    conns.append(conn)
    save_canvas(canvas)
    return canvas


def export_document(canvas: dict) -> dict:
    """把一份画布包成 v2 导出信封（单画布导出与全量包内画布共用这一份组装）。

    内置类型不重复写进文件（本仓库的 node_types.json 就是权威），只有扩展类型
    与外部节点会带 -- 否则导出体积白涨，而且会把内置语义冻进历史文件。
    """
    from . import node_spec

    body = dict(canvas)
    return {
        "format": "storyboard-canvas",
        "version": 2,
        "exported_at": now_ms(),
        "generator": {"app": "tingyin-canvas", "surface": "h3"},
        "nodeTypes": node_spec.embed(node_spec.used_ids(body.get("nodes"))),
        "canvas": body,
    }


def export_canvas(canvas_id: str) -> dict:
    """单画布导出：v2 信封内嵌「非内置节点类型」，换台机器也能认出这些节点。"""
    return export_document(load_canvas(canvas_id))


def normalize_import_payload(payload) -> dict:
    """把三种导出形态归一成「裸画布」，供各条导入通道共用：

    1. 画布页「导出画布」的 infinite-canvas 文档：nodes / connections 在**顶层**，
       `canvas` 只装 title / icon / viewport / settings 元信息（2026-11-13 实测，
       旧实现只看 canvas.nodes 会误判「导入文件不是有效画布」）；
    2. 后端单画布导出 `{format:"storyboard-canvas", nodeTypes:[...], canvas:{整份画布}}`；
    3. 裸画布 JSON（含全量包 zip 里 canvases/*.json）。

    信封字段（format/version/exported_at/generator/assets/nodeTypes/canvas）一律剥掉，
    再把元信息并回顶层；kind 是画布自身字段，保留。nodeTypes 里是「文档自带的节点
    类型定义」，属于标准层而不是画布数据，登记在 API 层（见 routes_canvas）。
    """
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="导入文件不是有效画布")
    meta = payload.get("canvas") if isinstance(payload.get("canvas"), dict) else None
    if isinstance(payload.get("nodes"), list):
        data = dict(payload)
        for key in ENVELOPE_KEYS:
            data.pop(key, None)
        if isinstance(meta, dict) and not isinstance(meta.get("nodes"), list):
            for key in ("title", "icon", "viewport", "settings"):
                if key not in data and key in meta:
                    data[key] = meta[key]
        return data
    if meta is not None and isinstance(meta.get("nodes"), list):
        return dict(meta)
    raise HTTPException(status_code=400, detail="导入文件不是有效画布")


def import_canvas(payload: dict) -> dict:
    canvas = dict(normalize_import_payload(payload))
    try:
        canvas_graph.validate(canvas.get("nodes"), canvas.get("connections"))
    except canvas_graph.GraphError as exc:
        raise HTTPException(status_code=400, detail=f"导入画布图结构非法：{exc}") from exc
    canvas["id"] = uuid.uuid4().hex
    canvas.setdefault("title", "导入的画布")
    canvas["title"] = str(canvas["title"])[:80]
    canvas["created_at"] = now_ms()
    canvas.pop("deleted_at", None)
    save_canvas(canvas)
    return canvas


# --------------------------------------------------------------- 命名版本

def _clean_version_id(version_id: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9_-]", "", str(version_id or ""))
    if not cleaned:
        raise HTTPException(status_code=400, detail="无效的版本 ID")
    return cleaned


def versions_root(canvas_id: str):
    return config.VERSION_DIR / _clean_id(canvas_id)


def _version_path(canvas_id: str, version_id: str):
    return versions_root(canvas_id) / f"{_clean_version_id(version_id)}.json"


def unit_fingerprints(canvas: dict) -> dict:
    """每个生成单元的提示词短哈希：用来判断「这一版到底改了哪几段」。"""
    prints = {}
    for node in canvas.get("nodes") or []:
        if not isinstance(node, dict) or node.get("type") != "minimax":
            continue
        texts = [str(seg.get("prompt") or "") for seg in (node.get("segments") or [])
                 if isinstance(seg, dict)]
        blob = "\n".join(texts)
        if blob.strip():
            prints[str(node.get("id"))] = hashlib.sha256(blob.encode("utf-8")).hexdigest()[:12]
    return prints


def _version_meta(canvas: dict, version_id: str, label: str, note: str,
                  auto: bool) -> dict:
    units = unit_fingerprints(canvas)
    nodes = canvas.get("nodes") or []
    return {
        "version_id": version_id,
        "canvas_id": canvas.get("id"),
        "label": label or "未命名版本",
        "note": note or "",
        "auto": bool(auto),
        "created_at": now_ms(),
        "title": canvas.get("title") or "",
        "node_count": len(nodes),
        "connection_count": len(canvas.get("connections") or []),
        "unit_count": len(units),
        "units": units,
        "prompt_sha256": hashlib.sha256(
            json.dumps(units, sort_keys=True).encode("utf-8")).hexdigest()[:16],
    }


def create_version(canvas_id: str, label: str = "", note: str = "",
                   auto: bool = False) -> dict:
    canvas = load_canvas_any(canvas_id)
    version_id = "ver_%s_%s" % (time.strftime("%Y%m%d-%H%M%S"), uuid.uuid4().hex[:6])
    meta = _version_meta(canvas, version_id, label, note, auto)
    payload = {"format": "storyboard-canvas-version", "version": 1, "meta": meta, "canvas": canvas}
    with LOCK:
        _atomic_write(_version_path(canvas_id, version_id), payload)
        _prune_versions(canvas_id)
    return meta


def list_versions(canvas_id: str) -> list[dict]:
    root = versions_root(canvas_id)
    if not root.is_dir():
        return []
    rows = []
    for path in root.glob("ver_*.json"):
        data = _safe_load(path)
        meta = (data or {}).get("meta")
        if isinstance(meta, dict):
            rows.append(meta)
    return sorted(rows, key=lambda item: item.get("created_at") or 0, reverse=True)


def get_version(canvas_id: str, version_id: str) -> dict:
    path = _version_path(canvas_id, version_id)
    data = _safe_load(path)
    if not isinstance(data, dict) or not isinstance(data.get("canvas"), dict):
        raise HTTPException(status_code=404, detail="版本不存在：%s" % version_id)
    return data


def _safe_load(path):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, json.JSONDecodeError):
        return None


def _prune_versions(canvas_id: str) -> None:
    rows = list_versions(canvas_id)
    if len(rows) <= MAX_VERSIONS:
        return
    for meta in rows[MAX_VERSIONS:]:
        _safe_unlink(_version_path(canvas_id, meta["version_id"]))


def restore_version(canvas_id: str, version_id: str, keep_current: bool = True) -> dict:
    """把画布恢复到某个命名版本。默认先把当前状态打一版，免得恢复本身不可逆。"""
    version = get_version(canvas_id, version_id)
    if keep_current:
        try:
            create_version(canvas_id, label="恢复前自动留档",
                           note="restore to %s 之前" % version_id, auto=True)
        except HTTPException:
            pass
    current = load_canvas_any(canvas_id)
    canvas = json.loads(json.dumps(version["canvas"]))
    canvas["id"] = current.get("id") or canvas_id
    canvas["created_at"] = current.get("created_at") or canvas.get("created_at")
    canvas.pop("deleted_at", None)
    for key in ("board_x", "board_y", "pinned", "project", "owner", "color"):
        if key in current:
            canvas[key] = current[key]
    save_canvas(canvas)
    return canvas


def diff_versions(canvas_id: str, left_id: str, right_id: str) -> dict:
    left = get_version(canvas_id, left_id)["meta"]
    right = get_version(canvas_id, right_id)["meta"]
    lu, ru = left.get("units") or {}, right.get("units") or {}
    changed = sorted(key for key in lu.keys() & ru.keys() if lu[key] != ru[key])
    return {
        "left": left_id, "right": right_id,
        "identical": left.get("prompt_sha256") == right.get("prompt_sha256"),
        "node_count": {"left": left.get("node_count"), "right": right.get("node_count")},
        "connection_count": {"left": left.get("connection_count"),
                             "right": right.get("connection_count")},
        "units_changed": changed,
        "units_added": sorted(ru.keys() - lu.keys()),
        "units_removed": sorted(lu.keys() - ru.keys()),
    }
