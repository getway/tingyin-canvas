# -*- coding: utf-8 -*-
"""全量 / 项目级 / 单画布导出导入（.zip 包）。

包结构：
  manifest.json            {format, version, kind, scope, project, exported_at, canvases, assets}
  canvases/<id>.json       画布（整份 JSON 原样保留，导入时重新分配 id）
  assets/<type>/<path>     画布引用到的素材（按原相对路径存放，URL 不变）

scope = "all"（默认，全部画布）| "project"（一个项目的画布）| "canvas"（指定 id 的画布）。

单画布包 = 这台画布的「关系 + 资源」：
  - 关系：整份画布 JSON，nodes / connections / viewport / params / logs / settings 全部原样带走
  - 资源：递归扫整份画布里的 /assets/ 与 /api/view 引用（不只 nodes，logs 里的成片也带走）
  - **不带**历史版本、快照、自动备份、生成任务记录——这些是运行历史，不是画布内容

项目包在 manifest 里写 project / projects，导入时即使画布没带 project 字段也能恢复分组；
导入还可以用 project_mode=target|clear 强制改挂到指定项目 / 完全不分组。

跨仓库兼容：导出仍写本仓库的 storyboard-package，但导入同时接受完整版
的 libtvs-package 包（两者结构一致，只有 format 标识不同）。

第三种布局：网页版「本地复刻」的 canvas.json + resources-manifest.json + resources/
（见 transfer_libtv.py），同一套 absorb 落盘，只是资源按包内清单定位。

设计取舍：
  - 媒体用 ZIP_STORED 且流式写入（图片/视频已压缩，再 deflate 只浪费 CPU，也不整读入内存）
  - 导入时素材“同路径同大小”直接跳过，可重复导入不产生多份
  - 画布总是生成新 id，避免覆盖本地已有画布
"""
from __future__ import annotations

import json
import os
import shutil
import tempfile
import time
import uuid
import zipfile
from pathlib import Path
from typing import Any, Iterable
from urllib.parse import parse_qs, unquote, urlparse

from fastapi import HTTPException

from . import canvas_graph, canvas_store, config, media, node_spec, transfer_libtv

MANIFEST_NAME = "manifest.json"
PACKAGE_FORMAT = "storyboard-package"
# 完整版导出的包结构完全一样，只有 format 标识不同：允许互相交接
ACCEPTED_FORMATS = frozenset({PACKAGE_FORMAT, "libtvs-package"})
PACKAGE_VERSION = 1
MAX_ENTRIES = 20000
MAX_UNCOMPRESSED = 20 * 1024 * 1024 * 1024
PROJECT_MODES = {"keep", "target", "clear"}
LOCAL_HOSTS = {"127.0.0.1", "localhost", "0.0.0.0", "[::1]"}


class ImportCancelled(Exception):
    """用户点了取消：已落盘的画布与素材保留，任务按「已取消」收尾。

    单独一个类型而不是 `Exception("已取消")`：上层要能区分「取消」与「真失败」，
    失败要红条＋原因，取消只该安静地停。
    """


class ExportCancelled(Exception):
    """导出被取消：半成品 zip 已经删掉，不返回任何路径（没有「导了一半的包」）。"""


def _iter_strings(value: Any) -> Iterable[str]:
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from _iter_strings(item)
    elif isinstance(value, list):
        for item in value:
            yield from _iter_strings(item)


def _local_url(value: str) -> str:
    """只认本机资源 URL；外链 / data: / 普通文本一律不进包。

    画布里也会存 `http://127.0.0.1:3200/assets/...` 这种绝对地址，
    归一化成 `/assets/...` 后与相对 URL 共用一套落盘规则。
    """
    text = str(value or "").strip()
    if not text or len(text) > 2048:
        return ""
    if text.startswith(("http://", "https://")):
        parsed = urlparse(text)
        if (parsed.hostname or "").lower() not in LOCAL_HOSTS:
            return ""
        text = parsed.path + (("?" + parsed.query) if parsed.query else "")
    if text.startswith("/assets/") or text.startswith("/api/view"):
        return text
    return ""


def asset_urls(canvas: dict) -> set[str]:
    """扫整份画布：nodes / logs / settings / connections / 视口里都可能挂着素材 URL。

    旧实现只读 nodes，logs 里的成片与参考图会静默漏掉（实测 21 台画布有 20 处）。
    """
    found = set()
    for text in _iter_strings(canvas):
        url = _local_url(text)
        if url:
            found.add(url)
    return found


def _source_for_url(url: str) -> tuple[Path | None, str]:
    """URL → (磁盘路径, 包内相对 assets 的路径)。"""
    raw = url.split("?", 1)[0]
    if raw.startswith("/assets/"):
        rel = unquote(raw[len("/assets/"):]).replace("\\", "/").strip("/")
        if not rel or ".." in rel.split("/") or not os.path.splitext(rel)[1]:
            return None, ""
        return media.resolve_asset_url(url), rel
    if url.startswith("/api/view"):
        query = parse_qs(urlparse(url).query)
        filename = os.path.basename((query.get("filename") or [""])[0])
        file_type = "output" if (query.get("type") or ["input"])[0] == "output" else "input"
        subfolder = (query.get("subfolder") or [""])[0].strip("/")
        if not filename:
            return None, ""
        rel = f"{file_type}/{subfolder + '/' if subfolder else ''}{filename}"
        path = media.resolve_comfy_local(filename, file_type, subfolder)
        return path, rel
    return None, ""


def collect_canvases(kind: str = "h3", include_deleted: bool = False,
                     project: str | None = None,
                     canvas_ids: list[str] | None = None) -> list[dict]:
    """project 非空时只收该项目下的画布（精确匹配画布 JSON 的 project 字段）。

    canvas_ids 用于「单画布」导出：指定了 id 就不再按 kind / project 筛，
    免得非 h3 类型、未分组或回收站之外的画布被静默漏掉。
    """
    wanted = canvas_store.normalize_kind(kind) if kind else ""
    wanted_project = str(project or "").strip()
    wanted_ids = {str(item).strip() for item in (canvas_ids or []) if str(item).strip()}
    result = []
    for canvas in canvas_store.iter_canvases(include_deleted):
        if wanted_ids:
            if str(canvas.get("id") or "") in wanted_ids:
                result.append(canvas)
            continue
        if wanted and canvas_store.normalize_kind(canvas.get("kind")) != wanted:
            continue
        if wanted_project and str(canvas.get("project") or "").strip() != wanted_project:
            continue
        result.append(canvas)
    return result


def _export_files(canvases: list[dict]) -> tuple[dict[str, Path], list[str]]:
    """先扫一遍：去重后的素材清单（包内相对路径 → 磁盘文件）＋ 找不到源文件的 URL。

    为什么先扫再写：进度分母必须是「这次要写多少字节」。边写边发现新素材的话，
    百分比只能跳着涨（导入那边踩过一次，见 `app/imports.py` 的字节口径）。
    """
    files: dict[str, Path] = {}
    missing: list[str] = []
    for canvas in canvases:
        for url in asset_urls(canvas):
            source, rel = _source_for_url(url)
            if not rel or rel in files:
                continue
            if not source or not source.is_file():
                if url not in missing:
                    missing.append(url)
                continue
            files[rel] = source
    return files, missing


def _write_asset(archive: zipfile.ZipFile, rel: str, source: Path,
                 report, done: int) -> int:
    """单个素材：R8 逐块流式写进 zip，写一块报一次进度（媒体不整读入内存）。"""
    info = zipfile.ZipInfo(f"assets/{rel}")
    info.compress_type = zipfile.ZIP_STORED       # 图片/视频已压缩，再 deflate 只浪费 CPU
    with open(source, "rb") as handle, archive.open(info, "w") as sink:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            sink.write(chunk)
            done += len(chunk)
            report(done, rel)
    return done


def _export_manifest(kind: str, scope: str, wanted_project: str, canvases: list[dict],
                     copied: dict[str, int], missing: list[str],
                     failed: list[dict] | None = None,
                     skipped_canvases: list[str] | None = None) -> dict:
    manifest = {
        "format": PACKAGE_FORMAT,
        "version": PACKAGE_VERSION,
        "kind": canvas_store.normalize_kind(kind) if kind else "h3",
        "scope": scope,
        # 单画布包不写 project：导入时别把一台未分组画布硬挂到某个项目
        "project": wanted_project if scope == "project" else "",
        # 包内出现过的项目名：旧画布可能没写 project，导入时用它兜底恢复分组
        "projects": sorted({str(item.get("project") or "").strip()
                            for item in canvases if str(item.get("project") or "").strip()}),
        "exported_at": canvas_store.now_ms(),
        "canvases": [{"id": item["id"], "title": item.get("title") or ""} for item in canvases],
        "assets": [{"path": rel, "size": size} for rel, size in sorted(copied.items())],
        "missing": missing,
        "failed_assets": failed or [],
        "skipped_canvases": skipped_canvases or [],
        "partial": bool(missing or failed or skipped_canvases),
    }
    if scope == "canvas":
        manifest["canvas"] = {
            "id": canvases[0]["id"],
            "title": canvases[0].get("title") or "",
            "assets": len(copied),
        }
    return manifest


def build_export_zip(kind: str = "h3", project: str | None = None,
                     canvas_ids: list[str] | None = None,
                     on_progress=None, should_stop=None) -> tuple[Path, dict]:
    """打包画布 + 引用素材，返回 (临时 zip, 统计)。

    `on_progress(done_bytes, total_bytes, state)` 供导出任务上报进度：分母是**素材总字节**
    （先扫一遍见 `_export_files`，条目数/画布数只作副标题）；`state` 含
    `scope / assets / canvases / current / total_bytes`。
    `should_stop()` 每块问一次，返回真就抛 `ExportCancelled`（半成品当场删掉）。
    """
    wanted_project = str(project or "").strip()
    wanted_ids = [str(item).strip() for item in (canvas_ids or []) if str(item).strip()]
    scope = "canvas" if wanted_ids else ("project" if wanted_project else "all")
    canvases = collect_canvases(kind, project=wanted_project, canvas_ids=wanted_ids)
    if not canvases:
        if wanted_ids:
            raise HTTPException(status_code=404,
                                detail="找不到画布「" + "、".join(wanted_ids[:3]) +
                                       "」，可能已删除或在回收站里")
        if wanted_project:
            raise HTTPException(status_code=404,
                                detail=f"项目「{wanted_project}」没有可导出的画布")
        raise HTTPException(status_code=404, detail="没有可导出的画布")

    state = {"scope": scope, "phase": "collect", "assets": 0, "total_bytes": 0,
             "canvases": [item["id"] for item in canvases], "current": "收集素材"}

    def report(done: int, current: str = "") -> None:
        if not on_progress:
            return
        state["current"] = current
        try:
            on_progress(int(done), int(state["total_bytes"] or 0), state)
        except Exception:            # noqa: BLE001 - 进度上报坏掉不许拦住宿主打包
            pass

    # 收集阶段也要有一条进度：几百台画布、上万个素材的包，光 stat 就要几秒，
    # 这段没消息的话卡片上的百分比是假的「0% 不动」。
    report(0, f"收集素材（{len(canvases)} 台画布）")
    files, missing = _export_files(canvases)
    state["total_bytes"] = sum(item.stat().st_size for item in files.values())
    state["phase"] = "pack"
    total_bytes = int(state["total_bytes"])

    config.ensure_dirs()
    fd, temp_name = tempfile.mkstemp(prefix="storyboard_export_", suffix=".zip")
    os.close(fd)
    target = Path(temp_name)

    copied: dict[str, int] = {}
    failed_assets: list[dict] = []
    skipped_canvases: list[str] = []
    written_canvases: list[dict] = []
    try:
        with zipfile.ZipFile(target, "w", allowZip64=True) as archive:
            report(0, "写入画布")
            for canvas in canvases:
                try:
                    archive.writestr(f"canvases/{canvas['id']}.json",
                                     json.dumps(canvas_store.export_document(canvas),
                                                ensure_ascii=False, indent=2))
                    written_canvases.append(canvas)
                except Exception as exc:  # noqa: BLE001 单台画布坏不拖垮整包
                    skipped_canvases.append(f"{canvas.get('title') or canvas.get('id')}：{exc}"[:200])
            if not written_canvases:
                raise HTTPException(status_code=500, detail="全部画布都无法序列化，导出中止")
            done = 0
            for rel, source in files.items():
                if should_stop and should_stop():
                    raise ExportCancelled("导出已取消")
                try:
                    # 先试开：权限/已删除在开 zip 条目之前拦下，条目不留半截
                    with open(source, "rb") as probe:
                        probe.read(1)
                    done = _write_asset(archive, rel, source, report, done)
                    copied[rel] = source.stat().st_size
                except ExportCancelled:
                    raise
                except Exception as exc:  # noqa: BLE001 单素材读失败跳过并记清单
                    failed_assets.append({"path": rel, "error": str(exc)[:200]})
                state["assets"] = len(copied)
            report(total_bytes, "写入清单")
            archive.writestr(MANIFEST_NAME, json.dumps(
                _export_manifest(kind, scope, wanted_project, written_canvases,
                                 copied, missing, failed_assets, skipped_canvases),
                ensure_ascii=False, indent=2))
    except Exception:
        target.unlink(missing_ok=True)
        raise
    canvases = written_canvases

    stats = {
        "canvases": len(canvases),
        "assets": len(copied),
        "bytes": sum(copied.values()),
        "missing": len(missing),
        "missing_urls": missing[:50],
        "failed_assets": failed_assets[:50],
        "skipped_canvases": skipped_canvases[:50],
        "partial": bool(missing or failed_assets or skipped_canvases),
        "size": target.stat().st_size,
        "project": wanted_project,
        "scope": scope,
        "canvas_ids": [item["id"] for item in canvases] if scope == "canvas" else [],
        "canvas_title": str(canvases[0].get("title") or "") if scope == "canvas" else "",
    }
    return target, stats


def _safe_member(name: str) -> str | None:
    cleaned = str(name or "").replace("\\", "/").lstrip("/")
    if not cleaned or cleaned.endswith("/"):
        return None
    parts = [part for part in cleaned.split("/") if part not in ("", ".")]
    if any(part == ".." for part in parts):
        return None
    return "/".join(parts)


def normalize_project_mode(mode: str | None) -> str:
    value = str(mode or "keep").strip().lower()
    return value if value in PROJECT_MODES else "keep"


def parse_import_scope(project: str, project_mode: str) -> tuple[str, str]:
    """两个导入路由共用：target 模式必须带项目名，其余模式忽略 project。"""
    mode = normalize_project_mode(project_mode)
    name = str(project or "").strip()[:80]
    if mode == "target" and not name:
        raise HTTPException(status_code=400, detail="导入到项目时请指定项目名")
    return mode, name


def project_for_canvas(canvas: dict, *, mode: str = "keep", project: str = "",
                       manifest_project: str = "") -> str:
    """导入后画布挂到哪个项目。

    keep   —— 画布自带 project 优先，缺失时用 manifest 的 project 兜底（项目包恢复分组）
    target —— 强制挂到 project（前端「导入到当前项目」）
    clear  —— 全部不分组
    """
    mode = normalize_project_mode(mode)
    if mode == "target":
        return str(project or "").strip()[:80]
    if mode == "clear":
        return ""
    own = str(canvas.get("project") or "").strip()
    return (own or str(manifest_project or "").strip())[:80]


def _read_manifest(archive: zipfile.ZipFile) -> tuple[dict, list[str]]:
    """manifest 是可选元数据：坏/缺/未知格式/高版本都不阻断导入，只进警告清单。"""
    warnings: list[str] = []
    try:
        if MANIFEST_NAME not in archive.namelist():
            return {}, ["包内没有 manifest.json，按目录结构兼容导入"]
        loaded = json.loads(archive.read(MANIFEST_NAME).decode("utf-8"))
        if not isinstance(loaded, dict):
            return {}, ["manifest.json 不是对象，已忽略并按目录结构导入"]
        fmt = str(loaded.get("format") or "")
        if fmt and fmt not in ACCEPTED_FORMATS:
            warnings.append(f"未知包格式「{fmt[:40]}」，已按画布包结构兼容导入")
            return {}, warnings
        try:
            version = int(loaded.get("version") or PACKAGE_VERSION)
        except (TypeError, ValueError):
            version = PACKAGE_VERSION
            warnings.append("manifest 版本号无法识别，已按 v1 兼容导入")
        if version > PACKAGE_VERSION:
            warnings.append(f"包版本 v{version} 高于当前 v{PACKAGE_VERSION}，已兼容导入可识别内容，新字段可能被忽略")
        return loaded, warnings
    except Exception:  # noqa: BLE001 - 包内 manifest 不属于可信输入
        return {}, ["manifest.json 损坏，已忽略并按目录结构导入"]


def import_package(path: Path, overwrite: bool = False, on_progress=None,
                   project_mode: str = "keep", project: str = "",
                   should_stop=None) -> dict:
    """导入 zip 包：素材落 assets/，画布生成新 id 后入库。

    on_progress(processed, total, state) 用于导入任务上报进度；
    state 含 assets / canvases / current / done_bytes / total_bytes
    （字节进度由这里记账，任务层直接拿去当分母——按条目数算会撒谎：
    一条 2GB 素材在 639 条目里只占 0.16%）。
    should_stop() 每条目问一次，返回真就抛 ImportCancelled（不影响已落盘的部分）。
    project_mode / project 控制导入后的项目归属，见 project_for_canvas。
    """
    if not zipfile.is_zipfile(path):
        raise HTTPException(status_code=400, detail="不是有效的 zip 包")
    config.ensure_dirs()
    skipped_canvases: list[str] = []
    failed_assets: list[dict] = []
    conflicts: list[dict] = []
    skipped_entries: list[str] = []
    warnings: list[str] = []
    imported_payloads: list[dict] = []
    # 包内画布自带的扩展类型定义：登记汇总，导入报告里如实告诉用户
    node_types: dict[str, list] = {"accepted": [], "rejected": [], "external": []}
    total_uncompressed = 0
    # 进度状态：三种包布局共用一份，谁解包谁往里加（libtv 包由 transfer_libtv 加）
    state: dict = {"assets": 0, "assets_skipped": 0, "processed": 0,
                   "canvases": [], "current": "", "done_bytes": 0, "total_bytes": 0}

    def report(total: int, current: str = "") -> None:
        if not on_progress:
            return
        state["current"] = current
        try:
            on_progress(state["processed"], total, state)
        except Exception:
            pass

    def absorb(payload, label: str) -> None:
        """归一 + 分配新 id + 落盘：canvases/*.json 与 libtv 的 canvas.json 共用一份。"""
        if isinstance(payload, dict):
            try:
                found = node_spec.register_document(payload.get("nodeTypes"))
            except Exception:  # noqa: BLE001 - 类型定义坏掉不该拦住宿主画布
                found = None
            if found:
                for key in ("accepted", "rejected", "external"):
                    node_types[key].extend(found.get(key) or [])
        try:
            canvas = canvas_store.normalize_import_payload(payload)
        except HTTPException:
            canvas = None
        if not isinstance(canvas, dict):
            skipped_canvases.append(label)
            return
        canvas = dict(canvas)
        try:
            canvas_graph.validate(canvas.get("nodes"), canvas.get("connections"))
        except canvas_graph.GraphError as exc:
            skipped_canvases.append(f"{label}（图结构非法：{exc}）")
            return
        canvas["id"] = uuid.uuid4().hex
        canvas["created_at"] = canvas_store.now_ms()
        canvas.pop("deleted_at", None)
        if not overwrite:
            canvas["title"] = str(canvas.get("title") or "导入的画布")[:80]
        final_project = project_for_canvas(
            canvas, mode=project_mode, project=project,
            manifest_project=manifest_project)
        if final_project:
            canvas["project"] = final_project
        else:
            canvas.pop("project", None)
        try:
            canvas_store.save_canvas(canvas)
        except Exception as exc:  # noqa: BLE001 单台落盘失败不拖垮整包
            skipped_canvases.append(f"{label}（落盘失败：{exc}）"[:200])
            return
        imported_payloads.append(canvas)
        state["canvases"].append({
            "id": canvas["id"],
            "title": canvas.get("title") or "",
            "project": final_project,
        })

    try:
        with zipfile.ZipFile(path, "r") as archive:
            infos = archive.infolist()
            if len(infos) > MAX_ENTRIES:
                raise HTTPException(status_code=413, detail="包内文件过多")
            for info in infos:
                total_uncompressed += int(info.file_size or 0)
            if total_uncompressed > MAX_UNCOMPRESSED:
                raise HTTPException(status_code=413, detail="包解压后体积超过限制")
            total_entries = max(1, len(infos))
            state["total_bytes"] = total_uncompressed
            report(total_entries, "开始解包")

            manifest, manifest_warnings = _read_manifest(archive)
            warnings.extend(manifest_warnings)
            manifest_project = str(manifest.get("project") or "").strip()[:80]

            if transfer_libtv.looks_like([info.filename for info in infos]):
                # libtv 网页版「本地复刻」包：资源按包内清单定位，画布仍走 absorb
                transfer_libtv.import_archive(archive, infos, state, report, absorb,
                                              should_stop=should_stop)
                if state.get("cancelled"):
                    raise ImportCancelled("导入已取消")
                state["processed"] = total_entries
            else:
                seen_assets: set[str] = set()
                for info in infos:
                    if should_stop and should_stop():
                        raise ImportCancelled("导入已取消")
                    state["processed"] += 1
                    name = _safe_member(info.filename)
                    try:
                        if not name:
                            if not info.filename.endswith("/"):
                                skipped_entries.append(info.filename[:160])
                        elif name.startswith("assets/"):
                            rel = name[len("assets/"):]
                            kind = rel.split("/", 1)[0] if rel else ""
                            if not (os.path.splitext(rel)[1] and kind in {"input", "output"}):
                                skipped_entries.append(name)
                            elif rel in seen_assets:
                                conflicts.append({"path": rel, "action": "包内重复条目，已保留先到的一份"})
                                state["assets_skipped"] += 1
                            else:
                                seen_assets.add(rel)
                                target = config.ASSET_DIR / rel
                                if (target.exists()
                                        and target.stat().st_size == int(info.file_size or 0)):
                                    state["assets_skipped"] += 1
                                else:
                                    if target.exists():
                                        conflicts.append({"path": rel, "action": "本地已有同路径不同大小，已用包内版本覆盖"})
                                    target.parent.mkdir(parents=True, exist_ok=True)
                                    # 先落临时文件再原子替换：CRC 坏/中途失败不留半截文件，
                                    # 也不毁掉本地原有同名素材（损坏隔离）
                                    tmp = target.with_name(target.name + f".part-{uuid.uuid4().hex[:8]}")
                                    try:
                                        with archive.open(info, "r") as source, open(tmp, "wb") as handle:
                                            shutil.copyfileobj(source, handle)
                                        os.replace(tmp, target)
                                    except Exception:
                                        tmp.unlink(missing_ok=True)
                                        raise
                                    state["assets"] += 1
                        elif name.startswith("canvases/") and name.endswith(".json"):
                            try:
                                payload = json.loads(archive.read(info).decode("utf-8"))
                            except Exception:  # noqa: BLE001 坏 JSON/CRC 只跳过这一台
                                skipped_canvases.append(name)
                            else:
                                absorb(payload, name)
                        elif name != MANIFEST_NAME:
                            skipped_entries.append(name)
                    except ImportCancelled:
                        raise
                    except Exception as exc:  # noqa: BLE001 单条目损坏隔离，其余继续
                        if name and name.startswith("assets/"):
                            failed_assets.append({"path": name[len("assets/"):],
                                                  "error": str(exc)[:200]})
                        else:
                            skipped_entries.append(f"{name or info.filename}：{exc}"[:200])
                    state["done_bytes"] += int(info.file_size or 0)
                    report(total_entries, os.path.basename(name or info.filename))
    except zipfile.BadZipFile as exc:
        raise HTTPException(status_code=400, detail=f"zip 解析失败：{exc}") from exc

    imported_canvases = state["canvases"]
    # 对账：导入画布引用的素材在包里/盘上都没有 → 缺失清单（不影响画布本身导入）
    missing_refs: list[str] = []
    for canvas in imported_payloads:
        for url in asset_urls(canvas):
            source, rel = _source_for_url(url)
            if rel and (not source or not source.is_file()) and url not in missing_refs:
                missing_refs.append(url)
    for url in (manifest.get("missing") or []):
        if isinstance(url, str) and url not in missing_refs:
            missing_refs.append(url)
    report(total_entries, "收尾")
    mode = normalize_project_mode(project_mode)
    return {
        "canvases": imported_canvases,
        "canvas_ids": [item["id"] for item in imported_canvases],
        "assets": state["assets"],
        "assets_skipped": state["assets_skipped"],
        "skipped_canvases": skipped_canvases,
        "failed_assets": failed_assets[:50],
        "conflicts": conflicts[:50],
        "missing_refs": missing_refs[:50],
        "missing": len(missing_refs),
        "warnings": warnings[:20],
        "skipped_entries": skipped_entries[:50],
        "partial": bool(skipped_canvases or failed_assets or missing_refs or warnings),
        # 包里自带的扩展类型定义：只在当前进程登记（不落盘），重启即忘 —— 想长期用
        # 得把类型装到 data/canvas-node-types/（画布「上传节点类型…」）
        "node_types": node_types,
        "indexed": count_media_files(),
        "bytes": total_uncompressed,
        "imported_at": int(time.time() * 1000),
        "project_mode": mode,
        "project": str(project or "").strip()[:80] if mode == "target" else "",
        "source_project": manifest_project,
        "scope": str(manifest.get("scope") or "all"),
        "projects": [str(item)[:80] for item in (manifest.get("projects") or [])
                     if isinstance(item, str)][:50],
    }


def count_media_files() -> int:
    """素材数量（本版本没有资产库索引，直接数盘上的文件，给导入报告用）。"""
    total = 0
    for root in (config.INPUT_DIR, config.OUTPUT_DIR):
        if not root.is_dir():
            continue
        for item in root.rglob("*"):
            try:
                if item.is_file():
                    total += 1
            except OSError:
                continue
    return total
