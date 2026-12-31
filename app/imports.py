# -*- coding: utf-8 -*-
"""导入任务：服务端执行 + 进度 + 导入记录。

为什么不在浏览器里循环导入：刷新/关页会中断，用户不知道导入到哪一步。
所以统一提交为服务端任务，记录由 `app/job_store.py` 统一管（与「数据目录迁移」
共用一份状态机；记录仍写 `data/imports/<id>.json`，旧记录照常列出来）。

**进度用字节，不用条目数**：实测一个真实包是 639 条目 / 6.94GB，按条目算的话一条
2GB 素材只推进 0.16%，百分比先爬后跳、还会提前显示 99%。分母取包的解压后总字节，
条目数降为副标题（「488/639 个文件」）。

导入是「逐项落盘」的：每导入一台画布就立即写盘；用户点取消时在**下一条目开始前**
收摊，已经进库的画布与已落盘的素材一律保留（R2）。
"""
from __future__ import annotations

import threading
import time
from pathlib import Path
from typing import Optional

from . import canvas_store, config, job_store, node_spec, transfer

# 兼容旧调用方（routes 曾经直接用这两个常量）
ACTIVE_STATUSES = job_store.ACTIVE_STATUSES
MAX_JOBS = job_store.MAX_JOBS

_INITED = False


def init() -> None:
    """进程启动后做一次清理：
    - 上一进程遗留的 running/queued 任务标记为中断（由 job_store 统一做）
    - 清理一天前的临时上传包
    """
    global _INITED
    if _INITED:
        return
    config.ensure_dirs()
    job_store.init()
    cutoff = time.time() - 24 * 3600
    for leftover in config.IMPORT_UPLOAD_DIR.glob("*.zip"):
        try:
            if leftover.stat().st_mtime < cutoff:
                leftover.unlink()
        except OSError:
            continue
    _INITED = True


# ------------------------------- 任务创建 -------------------------------

def _scoped_payload(payload: Optional[dict], project: str, project_mode: str) -> Optional[dict]:
    """JSON 导入：先归一成裸画布，再按目标项目规则注入 project 字段。

    归一必须先做：`infinite-canvas` 文档的 canvas 只是元信息，直接往里写 project
    会被 normalize 剥掉，target / clear 两种归属就静默失效。
    """
    if not isinstance(payload, dict):
        return payload
    data = canvas_store.normalize_import_payload(payload)
    if project_mode == "keep":
        return data
    clone = dict(data)
    clone["project"] = str(project or "").strip()[:80] if project_mode == "target" else ""
    return clone


def submit_json(entries: list[tuple[str, Optional[dict]]], project: str = "",
                project_mode: str = "keep", job_id: str = "",
                total_bytes: int = 0) -> dict:
    items = [{"name": name, "status": "pending", "canvas_id": "", "title": "", "error": ""}
             for name, _data in entries]
    job = job_store.create("import", job_id=job_id, sources=[name for name, _ in entries],
                           total=len(entries), items=items, project=project,
                           project_mode=transfer.normalize_project_mode(project_mode),
                           total_bytes=int(total_bytes or 0), stage="queue")
    threading.Thread(target=_run_json,
                     args=(job["id"], entries, job["project"], job["project_mode"]),
                     daemon=True).start()
    return job_store.get(job["id"]) or job


def submit_package(zip_path: Path, filename: str, project: str = "",
                   project_mode: str = "keep", job_id: str = "",
                   total_bytes: int = 0, retry_of: str = "") -> dict:
    job = job_store.create("import", job_id=job_id, sources=[filename], project=project,
                           project_mode=transfer.normalize_project_mode(project_mode),
                           total_bytes=int(total_bytes or 0), stage="queue",
                           package_path=Path(zip_path).name, retry_of=retry_of)
    threading.Thread(target=_run_package,
                     args=(job["id"], Path(zip_path), job["project"], job["project_mode"]),
                     daemon=True).start()
    return job_store.get(job["id"]) or job


# ------------------------------- 任务执行 -------------------------------

def _run_json(job_id: str, entries: list[tuple[str, Optional[dict]]],
              project: str = "", project_mode: str = "keep") -> None:
    job_store.patch(job_id, status="running", stage="write", current="开始导入画布")
    imported = 0
    failed = 0
    for index, (entry_name, payload) in enumerate(entries):
        if job_store.cancelled(job_id):
            _finish_cancelled(job_id, imported)
            return
        name = entry_name
        try:
            if payload is None:
                raise ValueError("JSON 解析失败")
            # 文档自带的节点类型定义先登记（内存生效），未知类型不影响导入
            node_spec.register_document(
                payload.get("nodeTypes") if isinstance(payload, dict) else None)
            canvas = canvas_store.import_canvas(_scoped_payload(payload, project, project_mode))
            item = {"name": name, "status": "succeeded", "canvas_id": canvas["id"],
                    "title": canvas.get("title") or "", "error": ""}
            imported += 1
        except Exception as exc:  # noqa: BLE001 - 单条失败不影响其余画布
            detail = getattr(exc, "detail", None) or str(exc)
            item = {"name": name, "status": "failed", "canvas_id": "", "title": "",
                    "error": str(detail)[:300]}
            failed += 1
        job = job_store.get(job_id) or {}
        items = list(job.get("items") or [])
        if index < len(items):
            items[index] = item
        job_store.progress(
            job_id, index + 1, len(entries), items=items,
            status="running", stage="write", processed=index + 1,
            imported=imported, failed=failed,
            current=f"{name} · {'成功' if item['status'] == 'succeeded' else '失败'}",
            force=True,
        )

    status = "succeeded" if failed == 0 else ("partial" if imported else "failed")
    job_store.finish(job_id, status, processed=len(entries), imported=imported, failed=failed,
                     stage="finalize", current="",
                     error="" if imported else "全部画布导入失败")


def _finish_cancelled(job_id: str, imported: int) -> None:
    """取消：把已经进库的数量写清楚，别让用户以为「什么都没发生」。"""
    job = job_store.get(job_id) or {}
    job_store.finish(job_id, "cancelled", stage="finalize", current="",
                     imported=int(job.get("imported") or imported),
                     assets=int(job.get("assets") or 0),
                     error="已取消；已写入的画布与素材保留，可重新导入剩余部分")


def _run_package(job_id: str, zip_path: Path, project: str = "",
                 project_mode: str = "keep") -> None:
    job_store.patch(job_id, status="running", stage="scan", current="读取压缩包")

    def on_progress(processed: int, total: int, state: dict) -> None:
        canvases = state.get("canvases") or []
        job_store.progress(
            job_id, int(state.get("done_bytes") or 0), int(state.get("total_bytes") or 0),
            processed=int(processed), total=int(total),
            assets=int(state.get("assets") or 0), imported=len(canvases),
            current=str(state.get("current") or ""), stage="write",
        )

    try:
        result = transfer.import_package(
            zip_path, on_progress=on_progress, project_mode=project_mode, project=project,
            should_stop=lambda: job_store.cancelled(job_id))
        items = [{"name": item.get("title") or item.get("id"), "status": "succeeded",
                  "canvas_id": item.get("id"), "title": item.get("title") or "", "error": ""}
                 for item in result.get("canvases") or []]
        skipped = result.get("skipped_canvases") or []
        items.extend({"name": name, "status": "failed", "canvas_id": "", "title": "",
                      "error": "画布 JSON 无法解析"} for name in skipped)
        imported = len(result.get("canvases") or [])
        failed = len(skipped)
        current = job_store.get(job_id) or {}
        # 一条画布都没进库就不能报 succeeded：老逻辑只看 failed，
        # 「包布局不认识」会变成 0 画布 / 0 失败 / 已完成，用户以为导完了。
        if not imported and not failed:
            status = "failed"
            error = ("包里没有可导入的画布：没找到 canvases/*.json，也没有 "
                     "canvas.json + resources-manifest.json")
        else:
            status = "partial" if (failed or result.get("partial")) else "succeeded"
            error = ""
        job_store.finish(
            job_id, status, stage="finalize",
            processed=int(current.get("total") or 0),
            imported=imported, failed=failed,
            assets=int(result.get("assets") or 0),
            bytes=int(result.get("bytes") or 0),
            total_bytes=int(result.get("bytes") or current.get("total_bytes") or 0),
            done_bytes=int(result.get("bytes") or current.get("done_bytes") or 0),
            source_project=str(result.get("source_project") or ""),
            missing=int(result.get("missing") or 0),
            missing_refs=list(result.get("missing_refs") or [])[:50],
            failed_assets=list(result.get("failed_assets") or [])[:50],
            conflicts=list(result.get("conflicts") or [])[:50],
            warnings=list(result.get("warnings") or [])[:20],
            skipped_entries=list(result.get("skipped_entries") or [])[:50],
            assets_skipped=int(result.get("assets_skipped") or 0),
            current="", items=items, error=error,
        )
    except transfer.ImportCancelled:
        _finish_cancelled(job_id, int((job_store.get(job_id) or {}).get("imported") or 0))
    except Exception as exc:  # noqa: BLE001 - 导入失败要回传原因
        job_store.finish(job_id, "failed", stage="finalize", current="",
                         error=str(getattr(exc, "detail", None) or exc))
    finally:
        # 包保留在上传目录（init 清理一天前的）：记录里可一键重试，不用重新上传
        try:
            retained = config.IMPORT_UPLOAD_DIR / f"retry-{job_id}.zip"
            if zip_path.is_file() and zip_path.resolve() != retained.resolve():
                zip_path.replace(retained)
            if retained.is_file():
                job_store.patch(job_id, package_path=retained.name)
        except OSError:
            pass


# ------------------------------- 查与删 -------------------------------

def get(job_id: str) -> Optional[dict]:
    return job_store.get(job_id)


def list_jobs(active_only: bool = False, limit: int = 50, include_items: bool = True) -> list[dict]:
    return job_store.list_jobs(kind="import", active_only=active_only, limit=limit,
                               include_items=include_items)


def retry(job_id: str) -> Optional[dict]:
    """用保留的上传包重新导入（冲突/缺失处理后重试；画布生成新 id 不覆盖）。"""
    job = job_store.get(job_id)
    if not job or job.get("kind") != "import":
        return None
    name = Path(str(job.get("package_path") or "")).name
    package = config.IMPORT_UPLOAD_DIR / name if name else None
    if not package or not package.is_file():
        return None
    sources = job.get("sources") or ["package.zip"]
    return submit_package(package, str(sources[0]), project=str(job.get("project") or ""),
                          project_mode=str(job.get("project_mode") or "keep"),
                          total_bytes=package.stat().st_size, retry_of=job_id)


def remove(job_id: str) -> bool:
    job = job_store.get(job_id) or {}
    name = Path(str(job.get("package_path") or "")).name
    if name.startswith("retry-"):
        (config.IMPORT_UPLOAD_DIR / name).unlink(missing_ok=True)
    return job_store.remove(job_id)


def cancel(job_id: str) -> Optional[dict]:
    return job_store.cancel(job_id)


def busy() -> int:
    """正在跑的导入任务数（含上传阶段）：路由用它做并发闸。"""
    return job_store.active_count("import")
