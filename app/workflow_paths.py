# -*- coding: utf-8 -*-
"""工作流文件路径：名称校验 + 落盘位置。

只依赖 `config`，谁要「这个名字对应哪个文件」都从这里取。`workflows.py`（注册表）与
`workflow_spec.py`（契约）都要这一小块，而它们互相依赖 —— 把这块下沉成叶子模块，
那条环就没了。`workflows` 仍然导出同名函数，老调用方一行不用改。
"""
from __future__ import annotations

import re

from fastapi import HTTPException

from . import config

# 允许一层子目录：canvas/（内置模板）与 imported/（用户导入）。层级上限仍是 2 段，
# 绝对路径与 `..` 由 _safe_rel 单独挡掉。
NAME_RE = re.compile(r"^[a-zA-Z0-9_\.\-\u4e00-\u9fa5]+(?:/[a-zA-Z0-9_\.\-\u4e00-\u9fa5]+)?\.json$")
MAX_NAME_DEPTH = 2


def safe_rel(name: str) -> str:
    """把工作流名归一成安全的相对路径；非法就 400。"""
    raw = str(name or "").strip().replace("\\", "/")
    if raw.startswith("/") or ".." in raw.split("/"):
        raise HTTPException(status_code=400, detail="非法的工作流名称")
    if not NAME_RE.match(raw):
        raise HTTPException(status_code=400, detail="非法的工作流名称")
    if len([part for part in raw.split("/") if part]) > MAX_NAME_DEPTH:
        raise HTTPException(status_code=400, detail="工作流目录层级过深")
    return raw


def path_of(name: str):
    """工作流名 → 磁盘上的绝对路径；越出工作流根就 400。"""
    rel = safe_rel(name)
    target = (config.WORKFLOW_DIR / rel).resolve()
    root = config.WORKFLOW_DIR.resolve()
    if root not in target.parents and target != root:
        raise HTTPException(status_code=400, detail="非法的工作流路径")
    return target
