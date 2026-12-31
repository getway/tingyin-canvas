# -*- coding: utf-8 -*-
"""技能包的 HTTP 门面：装 / 卸 / 列 / 读。

薄封装 `skill_packs` 的语义函数，不在这里放第二套判定。读写都是同步盘 IO，
所以除了上传那条（要先 await 读文件）之外一律用普通 `def`，让 FastAPI 自己
丢进线程池 —— `async def` 里做同步 IO 是 R7 明令禁止的。
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Body, File, Form, HTTPException, UploadFile
from fastapi.concurrency import run_in_threadpool

from . import film_lab, skill_pack_sync, skill_packs

router = APIRouter(tags=["skill-packs"])


def _err(exc: skill_packs.PackError) -> HTTPException:
    return HTTPException(status_code=exc.status, detail=str(exc))


def _int(value: Any, default: int = 0) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


@router.get("/api/prompt-skills/packs")
def list_packs():
    """已装的包 + 源目录候选。源路径由后端枚举，界面只做下拉。"""
    return {"packs": skill_packs.list_packs(),
            "source_root": str(skill_packs.source_root()),
            "sources": skill_packs.list_sources() + [
                {"name": "听音导演全流程（内置自研）", "path": "builtin:tingyin-director"},
                {"name": "视频工坊（内置）", "path": film_lab.SOURCE},
                {"name": "补镜导演（内置）", "path": "builtin:ty-shot-bridge"}]}


@router.post("/api/prompt-skills/packs")
def install_pack(payload: dict = Body(default={})):
    """从本机目录装一个包：`{source_dir, pack_id?, replace?}`。"""
    body = payload if isinstance(payload, dict) else {}
    source = str(body.get("source_dir") or "").strip()
    if not source:
        raise HTTPException(status_code=400,
                            detail="要装哪个目录？给 source_dir，或走 /upload 传 zip")
    try:
        pack = skill_packs.install_from_dir(source, str(body.get("pack_id") or ""),
                                            bool(body.get("replace")))
    except skill_packs.PackError as exc:
        raise _err(exc) from exc
    return {"ok": True, "pack": pack}


@router.post("/api/prompt-skills/packs/upload")
async def upload_pack(file: UploadFile = File(...),
                    pack_id: str = Form(""),
                    replace: bool = Form(False)):
    """上传 zip 装一个包；`pack_id` / `replace` 与目录装同义（换包不用先删）。

    解压落盘是同步 IO，丢线程池（R7）。
    """
    raw = await file.read(skill_packs.MAX_TOTAL + 1)
    if len(raw) > skill_packs.MAX_TOTAL:
        raise HTTPException(status_code=413,
                            detail="zip 超过 %d MB" % (skill_packs.MAX_TOTAL // 1024 // 1024))
    try:
        pack = await run_in_threadpool(skill_packs.install_from_zip, raw,
                                         pack_id.strip(), replace)
    except skill_packs.PackError as exc:
        raise _err(exc) from exc
    return {"ok": True, "pack": pack}


@router.post("/api/prompt-skills/packs/remote")
def install_remote_pack(payload: dict = Body(default={})):
    """从外部 GitHub / Gitee / GitCode 链接拉取并安装：`{url, pack_id?, replace?}`。"""
    body = payload if isinstance(payload, dict) else {}
    try:
        return skill_pack_sync.install_from_url(
            str(body.get("url") or ""),
            str(body.get("pack_id") or ""),
            bool(body.get("replace")),
        )
    except skill_packs.PackError as exc:
        raise _err(exc) from exc


@router.post("/api/prompt-skills/packs/update-all")
def update_all_packs():
    """批量更新全部已安装的外部 GitHub 技能包。"""
    try:
        return skill_pack_sync.update_all()
    except skill_packs.PackError as exc:
        raise _err(exc) from exc


@router.post("/api/prompt-skills/packs/{pack_id}/update")
def update_one_pack(pack_id: str, payload: dict = Body(default={})):
    """一键更新单个已安装的外部 GitHub 技能包（含 laoli 等第三方包）。"""
    body = payload if isinstance(payload, dict) else {}
    try:
        return skill_pack_sync.update_pack(pack_id, str(body.get("url") or ""))
    except skill_packs.PackError as exc:
        raise _err(exc) from exc


@router.delete("/api/prompt-skills/packs/{pack_id}")
def remove_pack(pack_id: str):
    try:
        return skill_packs.uninstall(pack_id)
    except skill_packs.PackError as exc:
        raise _err(exc) from exc


@router.get("/api/prompt-skills/packs/{pack_id}/files")
def pack_files(pack_id: str):
    try:
        return skill_packs.files(pack_id)
    except skill_packs.PackError as exc:
        raise _err(exc) from exc


@router.post("/api/prompt-skills/packs/{pack_id}/read")
def read_pack(pack_id: str, payload: dict = Body(default={})):
    """分页读原文：`{path, cursor?, limit?}`。content 一字不改。"""
    body = payload if isinstance(payload, dict) else {}
    try:
        return skill_packs.read_page(pack_id, str(body.get("path") or ""),
                                     str(body.get("cursor") or ""),
                                     _int(body.get("limit")))
    except skill_packs.PackError as exc:
        raise _err(exc) from exc
