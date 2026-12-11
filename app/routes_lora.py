# -*- coding: utf-8 -*-
"""LoRA 清单接口：设置页配目录，画布节点 / 应用页从中挑。

三个端点，对应三件不同的事：
  GET  /api/lora/options   → 可选项（按业务类别分组，带 loadable 与原因）
  GET  /api/lora/dirs      → 当前生效的目录 + 它从哪来（文件 / 环境变量 / ComfyUI 默认）
  POST /api/lora/dirs      → 保存目录列表（空列表 = 跟随 ComfyUI 默认）

为什么清单不在前端算：候选要与 ComfyUI 的 `object_info` 枚举对齐，而那张表只有
服务端有缓存（9MB，前端自己拉一次要 4-5 秒）。见 `app/lora_lib.py`。
"""
from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Body, HTTPException

from . import lora_lib

router = APIRouter()


@router.get("/api/lora/options")
def lora_options(fresh: bool = False):
    """LoRA 候选。`fresh=1` 跳过 60 秒缓存（用户刚往目录里丢了新文件时用）。"""
    try:
        return lora_lib.library(fresh=bool(fresh))
    except Exception as exc:  # noqa: BLE001 - 目录不可读不该让整个页面白屏
        raise HTTPException(status_code=500, detail=f"扫描 LoRA 目录失败：{exc}") from exc


@router.get("/api/lora/dirs")
def get_lora_dirs():
    """当前生效的目录。`default` 给设置页做「恢复默认」的落点，不在代码里写死路径。"""
    conf = lora_lib.configured()
    return {
        "dirs": [str(item) for item in conf["dirs"]],
        "source": conf["source"],
        "default": [str(item) for item in lora_lib.default_dirs()],
    }


@router.post("/api/lora/dirs")
def save_lora_dirs(payload: Optional[dict] = Body(default={})):
    raw = (payload or {}).get("dirs")
    if raw is None:
        raw = []
    if not isinstance(raw, list):
        raise HTTPException(status_code=400, detail="dirs 必须是数组")
    try:
        saved = lora_lib.save([str(item) for item in raw])
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    conf = lora_lib.configured()
    return {
        "ok": True,
        "dirs": [str(item) for item in conf["dirs"]],
        "source": conf["source"],
        "default": [str(item) for item in lora_lib.default_dirs()],
        "saved": saved["dirs"],
    }
