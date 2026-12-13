# -*- coding: utf-8 -*-
"""画布索引：列表类接口的旁路缓存（画布 JSON 仍是唯一真相）。

为什么需要
----------
`data/canvases/<id>.json` 一台画布一个文件，本机最大的已经 4.7MB。列表、项目分组、
状态计数原来每次请求都把全部文件读进内存解析一遍，耗时随「画布数 × 单台体积」线性
上涨。索引把每台画布的**摘要**（`canvas_store.record()` 那一份）放在
`data/canvases/_index.json`，列表接口只读摘要。

怎么保证不陈旧
--------------
不靠猜「文件变没变」：每条记录存着当时那个文件的 size + mtime_ns，每次同步先
`os.scandir` 拿一遍 stat（几百个 stat 是毫秒级），只有 size/mtime 对不上的文件才
重新解析。所以外部手改 JSON、从备份拷回来、脚本批量改，都会在下一次列表时自动跟上；
索引文件本身读不出来就整份重建，不会因为它把画布弄丢。

读不出 JSON 的文件**不跳过**：记成 `corrupt` 条目，由调用方摆到界面上（见
`canvas_store.corrupt_canvases()`），免得一台坏掉的画布在列表里静默消失。

不变量：索引是**可删的派生数据**。删掉它下次同步重建；它不参与保存、命名版本、
导入导出，也不被任何写盘路径当成真相。
"""
from __future__ import annotations

import json
import os
import threading
import uuid
from pathlib import Path
from typing import Callable, Optional

from . import config, diag

INDEX_NAME = "_index.json"
FORMAT = "canvas-index"
VERSION = 1
LOCK = threading.RLock()
# 读文件前后各 stat 一次；对不上说明读到一半被换掉，重读。超过次数就放弃「对齐」，
# 记一条 size=0 的条目逼下次同步重解析 —— 宁可多解析一次，也不留对不上的摘要。
_MAX_READS = 3

Summarize = Callable[[dict], dict]


def index_path() -> Path:
    return config.CANVAS_DIR / INDEX_NAME


def _load() -> dict[str, dict]:
    """读索引文件；不存在 / 读不出来 / 格式不对都当空（下次同步重建）。"""
    try:
        with open(index_path(), "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, json.JSONDecodeError):
        return {}
    if not isinstance(data, dict) or data.get("format") != FORMAT:
        return {}
    entries = data.get("entries")
    if not isinstance(entries, dict):
        return {}
    return {str(name): row for name, row in entries.items() if isinstance(row, dict)}


def _write(entries: dict[str, dict]) -> None:
    """原子写索引。失败只记降级：它是缓存，写不进去下次照样能重建。"""
    path = index_path()
    tmp = path.with_suffix(".%s.tmp" % uuid.uuid4().hex[:8])
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump({"format": FORMAT, "version": VERSION, "entries": entries},
                      handle, ensure_ascii=False)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    except OSError as exc:
        diag.note("canvas_index.write", exc, path.name)
        try:
            tmp.unlink()
        except OSError:
            pass


def _scan() -> dict[str, os.stat_result]:
    """目录里当前有哪些画布文件（跳过 `_` / `.` 开头的，和 canvas_store 同一口径）。"""
    try:
        with os.scandir(config.CANVAS_DIR) as it:
            return {item.name: item.stat() for item in it
                    if item.name.endswith(".json")
                    and not item.name.startswith(("_", "."))
                    and item.is_file()}
    except OSError:
        return {}


def _corrupt_entry(stat: os.stat_result, reason: str) -> dict:
    return {"size": stat.st_size, "mtime_ns": stat.st_mtime_ns, "corrupt": reason[:300]}


def _parse(path: Path, summarize: Summarize) -> Optional[tuple[dict, os.stat_result]]:
    """读一份画布并算摘要，返回 (摘要, stat)；读不出来返回 None。"""
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(data, dict):
        return None
    try:
        return summarize(data), path.stat()
    except Exception as exc:  # noqa: BLE001 - 一台怪画布不能把整个列表打成 500
        diag.note("canvas_index.summarize", exc, path.name)
        return None


def _read_entry(path: Path, summarize: Summarize) -> dict:
    """解析一个文件 → 索引条目。读不出来就记 corrupt，不抛。"""
    for _ in range(_MAX_READS):
        before = path.stat()
        parsed = _parse(path, summarize)
        after = path.stat()
        if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
            continue                       # 读到一半被换掉了：重来
        if parsed is None:
            return _corrupt_entry(after, "读不出画布 JSON（文件损坏或不是画布对象）")
        return {"size": after.st_size, "mtime_ns": after.st_mtime_ns, "record": parsed[0]}
    # 连续被换：内容可能是旧的，size 记 0 让下次同步一定重解析
    parsed = _parse(path, summarize)
    if parsed is None:
        return {"size": 0, "mtime_ns": 0, "corrupt": "读不出画布 JSON（文件损坏或不是画布对象）"}
    return {"size": 0, "mtime_ns": 0, "record": parsed[0]}


def _fresh(prev: Optional[dict], stat: os.stat_result) -> bool:
    return bool(prev
                and prev.get("size") == stat.st_size
                and prev.get("mtime_ns") == stat.st_mtime_ns
                and ("record" in prev or "corrupt" in prev))


def entries(summarize: Summarize) -> dict[str, dict]:
    """让索引与目录一致，返回 {文件名: 条目}。条目要么带 record，要么带 corrupt。"""
    with LOCK:
        cached = _load()
        stats = _scan()
        fresh: dict[str, dict] = {}
        changed = len(cached) != len(stats)
        for name, stat in stats.items():
            prev = cached.get(name)
            if _fresh(prev, stat):
                fresh[name] = prev
                continue
            fresh[name] = _read_entry(config.CANVAS_DIR / name, summarize)
            changed = True
        if changed:
            _write(fresh)
        return fresh


def records(summarize: Summarize, *, include_deleted: bool = False) -> list[dict]:
    """摘要列表（不含损坏文件）。回收站口径与 `iter_canvases` 一致。"""
    rows: list[dict] = []
    for entry in entries(summarize).values():
        record = entry.get("record")
        if not isinstance(record, dict):
            continue
        if bool(record.get("deleted_at")) != include_deleted:
            continue
        rows.append(record)
    return rows


def corrupt(summarize: Summarize) -> list[dict]:
    """读不出 JSON 的画布文件，按文件名排序。列表里看不到它们，但文件还在盘上。"""
    rows: list[dict] = []
    for name, entry in entries(summarize).items():
        if "corrupt" not in entry:
            continue
        rows.append({
            "file": name,
            "id": name[:-5] if name.endswith(".json") else name,
            "size": int(entry.get("size") or 0),
            "mtime_ns": int(entry.get("mtime_ns") or 0),
            "error": str(entry.get("corrupt") or ""),
        })
    return sorted(rows, key=lambda row: row["file"])


_MEDIA: dict[str, dict] = {}
_MEDIA_LOCK = threading.Lock()


def _read_media(path: Path, collect) -> Optional[dict]:
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(data, dict):
        return None
    try:
        return collect(data)
    except Exception as exc:  # noqa: BLE001 - 一台怪画布不能把引用统计打成 500
        diag.note("canvas_index.media", exc, path.name)
        return None


def media_index(collect) -> dict[str, dict]:
    """每个画布文件里的素材引用（按文件归组），按 size + mtime 增量刷新。

    `collect(画布 dict)` 由调用方给（这里是资产查询的采集器），返回
    `{"id", "title", "nodes": [{"id", "type", "title", "urls"}]}`；回收站里的画布返回 None。
    **不落盘**：进程内缓存，重启后第一次调用重建；文件改过（size / mtime 变了）才重解析。
    """
    with _MEDIA_LOCK:
        stats = _scan()
        fresh: dict[str, dict] = {}
        for name, stat in stats.items():
            prev = _MEDIA.get(name)
            if prev and prev["size"] == stat.st_size and prev["mtime_ns"] == stat.st_mtime_ns:
                fresh[name] = prev
                continue
            fresh[name] = {"size": stat.st_size, "mtime_ns": stat.st_mtime_ns,
                           "media": _read_media(config.CANVAS_DIR / name, collect)}
        _MEDIA.clear()
        _MEDIA.update(fresh)
        return fresh


def reset_for_tests() -> None:
    """测试用：删掉索引文件，强制下次同步重建。"""
    try:
        index_path().unlink()
    except OSError:
        pass
