# -*- coding: utf-8 -*-
"""版本能力的单项接口。

全量清单并进既有的 `/api/edition`（它本来就在报 edition / generation / version），
不再另开 `/api/edition` —— 同一个路径两处定义，后注册的那个会被前一个遮掉，
而且前端得记住「能力从哪条拿」。这里只留**按名字取一项**：界面只有一张卡时用它，
省得为了一个 feature 拉全部文案。
"""
from __future__ import annotations

from fastapi import APIRouter, HTTPException

from . import edition

router = APIRouter()


@router.get("/api/edition/feature/{name}")
def read_one(name: str):
    """单个能力：可用性 + 说明 + 获取方式。"""
    feats = edition.features()
    if name not in feats:
        raise HTTPException(status_code=404, detail=f"没有这个能力：{name}")
    return feats[name]
