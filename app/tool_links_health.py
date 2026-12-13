# -*- coding: utf-8 -*-
"""按渠道体检一条画布工具：它绑的应用，在那些机器上到底能不能跑。

为什么要有这一层：远程 GPU 是渠道里的另一个执行端，而**机器与机器的节点包、权重
可以不一样**。工具面板不能只说「绑了哪个应用」，还得能回答「绑的这台机器认不认
它」—— 判定复用现成的 `workflow_health.check`（核节点 / 模型 / 必填 / 占位符），
这里只负责把探测打到指定的执行端上（`comfy.target_scope`）并按机器摊开。

两条硬规矩：
  1. **不写体检缓存**（`save=False`）：那份缓存是「当前执行端」的口径，按机器各查
     一次再写进去，会让应用库的徽标变成某台机器的结论。
  2. 拿不到执行端也返回报告，不抛 —— 连不上是体检结论，不是接口错误。
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Body, HTTPException

router = APIRouter()

MAX_MACHINES = 8


def _machines(channel_id: str) -> list[dict]:
    """这条渠道此刻允许的执行端（失效节点已被 expand 过滤掉）。"""
    from . import channels

    nodes = {str(n["key"]): n for n in channels.available_nodes()}
    keys = [k for k in channels.expand(channel_id) if k in nodes][:MAX_MACHINES]
    return [nodes[k] for k in keys]


def _blank_item(detail: str) -> dict:
    return {"code": "executor_down", "level": "error", "title": "体检没跑成",
            "detail": detail, "steps": [], "paths": [], "fixable": False,
            "fix_kind": "none", "ai_prompt": "", "action": {}}


def _one(app_id: str, node: dict) -> dict:
    """在一台机器上体检一次。`target_scope` 让 object_info 打到这一台。"""
    from . import comfy, diag, workflow_health

    target = {"base": str(node.get("url") or ""), "id": str(node.get("key") or ""),
              "label": str(node.get("label") or "")}
    try:
        with comfy.target_scope(target):
            report = workflow_health.check(app_id, save=False)
    except Exception as exc:  # noqa: BLE001 - 单台机器失败不该让整次请求 500
        diag.note("tool_links.health", exc, target["id"])
        report = {"ok": False, "level": "error", "counts": {"error": 1, "warn": 0},
                  "items": [_blank_item(str(exc)[:300])]}
    return {"key": target["id"], "label": target["label"], "url": target["base"],
            "ok": bool(report.get("ok")), "level": str(report.get("level") or "warn"),
            "counts": report.get("counts") or {"error": 0, "warn": 0},
            "items": [{"code": str(i.get("code") or ""),
                       "level": str(i.get("level") or ""),
                       "title": str(i.get("title") or ""),
                       "detail": str(i.get("detail") or ""),
                       "steps": [str(s) for s in (i.get("steps") or [])]}
                      for i in (report.get("items") or [])]}


@router.post("/api/tool-links/health")
def tool_health(body: dict = Body(default={})):
    """`{slot, channel?}`：不传 channel 就用这条槽位自己钉的渠道（都没钉 = 全局默认）。"""
    from . import tool_links

    slot_id = str((body or {}).get("slot") or "").strip()
    slot_row = tool_links.slot(slot_id)
    if not slot_row:
        raise HTTPException(status_code=404, detail=f"没有这个工具槽位：{slot_id}")
    item = tool_links.resolve(slot_row)
    app_id = str((item.get("app") or {}).get("id") or "")
    if not app_id:
        raise HTTPException(status_code=400, detail="这条入口还没关联应用，先选一个再体检")
    cid = str((body or {}).get("channel") or item.get("channel") or "").strip()
    machines: list[dict[str, Any]] = [_one(app_id, node) for node in _machines(cid)]
    return {"slot": slot_id, "app": app_id, "channel": cid, "machines": machines}
