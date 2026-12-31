# -*- coding: utf-8 -*-
"""LoRA 清单接口：设置页配目录，画布节点 / 应用页从中挑。

四个端点，对应四件不同的事：
  GET  /api/lora/options   → 可选项（按业务类别分组，带 loadable 与原因）
  GET  /api/lora/builtin   → 某个模型工作流自带的 LoRA（名字 + 当前强度 + 节点号）
  GET  /api/lora/dirs      → 当前生效的目录 + 它从哪来（文件 / 环境变量 / ComfyUI 默认）
  POST /api/lora/dirs      → 保存目录列表（空列表 = 跟随 ComfyUI 默认）

为什么清单不在前端算：候选要与 ComfyUI 的 `object_info` 枚举对齐，而那张表只有
服务端有缓存（9MB，前端自己拉一次要 4-5 秒）。见 `app/lora_lib.py`。
"""
from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Body, HTTPException

from . import config, gen_catalog, lora_inject, lora_lib, workflows

router = APIRouter()


@router.get("/api/lora/builtin")
def lora_builtin(model: str = ""):
    """某个模型工作流自带的 LoRA 清单（模板作者预置的那几条权重）。

    为什么要单独一个端点：用户叠自己的风格 LoRA「没效果」，多半是模板里本来就
    有一条风格 LoRA 盖着它。把自带的连名字带强度摆出来，问题一眼可见；
    强度随 `loras` 里带 `node` 的行一起提交即可覆盖（不占追加路数）。
    """
    if not model.strip():
        raise HTTPException(status_code=400, detail="缺少 model")
    raw_model = model.strip()
    entry = gen_catalog.model(raw_model)
    workflow_name = str((entry or {}).get("workflow") or "")
    if not workflow_name:
        # 也认工作流路径（长视频节点按首段模板问自带 LoRA：canvas/WF-13-...json）
        try:
            workflows.load(raw_model)
        except Exception as exc:  # noqa: BLE001 - 不认识就按 404 报
            raise HTTPException(status_code=404, detail=f"未知的模型：{model}") from exc
        workflow_name = raw_model
    if not workflow_name:
        return {"model": model, "items": []}
    try:
        workflow = workflows.load(workflow_name)
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001 - 模板读不出来不该让面板白屏
        raise HTTPException(status_code=500, detail=f"读取工作流失败：{exc}") from exc
    return {"model": model, "workflow": workflow_name,
            "items": lora_inject.builtin(workflow)}


@router.get("/api/lora/options")
def lora_options(fresh: bool = False, channel: str = ""):
    """LoRA 候选。`fresh=1` 跳过缓存；`channel=` 按该渠道的执行端枚举
    （远程渠道问远程机器的清单，不回落本机地址）。"""
    try:
        return lora_lib.library(fresh=bool(fresh), channel=channel)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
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
