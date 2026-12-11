# -*- coding: utf-8 -*-
# hardcode-audit: data-layer —— 状态中文标签、字段白名单是数据，不是端点/模型表。
"""核验清单：把跑片快照整理成「能拿给别人看」的交付记录。

和 `snapshots.manifest()` 的分工：

  - `manifest()` 是**内部评审**用的紧凑表（时间 / 单元 / seed / 产物），贴进团队文档；
  - 本模块产**对外交付**的两份：JSON 全量 + Markdown 摘要。字段带模型归属、
    提示词全文与指纹、参考素材指纹、父子谱系；**失败记录也在内** —— 抽卡废片
    本身就是审计的一部分，只列成功的等于把返工抹掉。

为什么读快照本体而不只读索引：索引里的 `prompt_head` 只有 60 字，也没有
`provider` / `model_id`；而要回答的恰恰是「这一镜是谁家的哪个模型出的、
当时的提示词原文是什么」，只能回本体取。快照本体是小 JSON，一次导出读几百条可接受。

为什么不在这里写盘：本模块只产出内存结构，落盘交给路由层（导出即下载），
避开 R2 的 tmp + os.replace 约束，也让同一份数据既能当 JSON 也能当 Markdown。
"""
from __future__ import annotations

import hashlib
import time
from typing import Any

from . import snapshots

MAX_RECORDS = 1000

_STATUS_CN = {"succeeded": "成功", "failed": "失败", "running": "运行中",
              "submitted": "已提交", "unknown": "未知"}


def _prompt_sha(prompt: str) -> str:
    """完整 64 位。审计记录要能独立核验，截断的哈希只能去重、不能校验。"""
    return hashlib.sha256(prompt.encode("utf-8")).hexdigest()


def _media_rows(rec: dict) -> list[dict]:
    rows: list[dict] = []
    for item in rec.get("media") or []:
        if not isinstance(item, dict):
            continue
        rows.append({
            "filename": item.get("filename") or "",
            "role": item.get("role") or "",
            "sha256": str(item.get("sha256") or ""),
            "bytes": item.get("bytes"),
            "referenced": item.get("referenced", True),
        })
    return rows


def _row(rec: dict, index_row: dict) -> dict:
    """一条快照 → 一条审计记录。字段名直白，方便被外部脚本直接消费。"""
    prompt = str(rec.get("prompt") or "")
    media = _media_rows(rec)
    return {
        "snapshot_id": rec.get("snapshot_id") or "",
        "task_id": rec.get("task_id") or "",
        "canvas_id": rec.get("canvas_id") or "",
        "node_id": rec.get("node_id") or "",
        "segment_id": rec.get("segment_id") or "",
        "label": rec.get("label") or "",
        "status": index_row.get("status") or rec.get("status") or "",
        "created_at": rec.get("created_at") or 0,
        "finished_at": rec.get("finished_at"),
        "type": rec.get("type") or "",
        "provider": rec.get("provider") or "",
        "model_id": rec.get("model_id") or "",
        "seed": rec.get("seed"),
        "params": rec.get("params") or {},
        "prompt": prompt,
        "prompt_sha256": _prompt_sha(prompt),
        "workflow_name": rec.get("workflow_name") or "",
        "workflow_sha256": (rec.get("workflow") or {}).get("sha256") or "",
        "media": media,
        "media_count": len(media),
        "result_url": (rec.get("result") or {}).get("url") or "",
        "parent": rec.get("parent") or "",
        "error": str(rec.get("error") or "")[:300],
    }


def _counts(records: list[dict]) -> dict:
    out: dict[str, int] = {}
    for item in records:
        key = str(item.get("status") or "unknown")
        out[key] = out.get(key, 0) + 1
    return out


def _counts_text(counts: dict) -> str:
    if not counts:
        return "无"
    order = ["succeeded", "failed", "running", "submitted"]
    keys = [key for key in order if key in counts]
    keys += [key for key in counts if key not in order]
    return " / ".join("%s %d" % (_STATUS_CN.get(key, key), counts[key]) for key in keys)


def _models(records: list[dict]) -> list[dict]:
    """按供应商 + 模型汇总条数：直接回答「这一集分别用了哪些模型、各多少次」。"""
    tally: dict[tuple[str, str], int] = {}
    for item in records:
        key = (str(item.get("provider") or "-"), str(item.get("model_id") or "-"))
        tally[key] = tally.get(key, 0) + 1
    rows = [{"provider": key[0], "model_id": key[1], "count": value}
            for key, value in tally.items()]
    rows.sort(key=lambda row: row["count"], reverse=True)
    return rows


def audit(canvas_id: str = "", include_failed: bool = True,
          limit: int = MAX_RECORDS) -> dict:
    """一张画布的核验清单。`include_failed=False` 时只看成功的。

    `lost_files` 是索引有记录、快照文件却已丢的条数 —— 它非零意味着这份
    清单不完整，导出时应该显式告诉人，而不是静默少几行。
    """
    index_rows = snapshots.list_snapshots(canvas_id=canvas_id, limit=limit)
    records: list[dict] = []
    skipped = 0
    lost = 0
    for row in index_rows:
        status = str(row.get("status") or "")
        if not include_failed and status != "succeeded":
            skipped += 1
            continue
        rec = snapshots.get(row["snapshot_id"], soft=True)
        if not rec:
            lost += 1
            continue
        records.append(_row(rec, row))
    return {
        "canvas_id": canvas_id,
        "generated_at": time.time(),
        "total": len(records),
        "skipped_failed": skipped,
        "lost_files": lost,
        "counts": _counts(records),
        "models": _models(records),
        "records": records,
    }


def _cell(value: Any) -> str:
    """表格单元格：竖线会把 markdown 表格切碎，统一换掉。"""
    text = str(value if value is not None else "-")
    return text.replace("|", "/") or "-"


def _detail_line(item: dict) -> str:
    stamp = time.strftime("%m-%d %H:%M", time.localtime(item.get("created_at") or 0))
    seconds = "-"
    if item.get("finished_at") and item.get("created_at"):
        delta = float(item["finished_at"]) - float(item["created_at"])
        if delta > 0:
            seconds = "%.1f" % delta
    model = item.get("model_id") or "-"
    if item.get("provider"):
        model = "%s / %s" % (item["provider"], model)
    produced = (item.get("result_url") or "").split("/")[-1] or "-"
    status = str(item.get("status") or "-")
    return "| %s | %s | %s | %s | %s | %s | %d | %s | `%s` |" % (
        stamp, _cell(item.get("label") or item.get("node_id")),
        _STATUS_CN.get(status, status), _cell(model), _cell(item.get("seed")), seconds,
        item.get("media_count") or 0, _cell(produced), item.get("snapshot_id"))


def audit_markdown(canvas_id: str = "", include_failed: bool = True) -> str:
    """人读摘要：模型分布 + 状态统计 + 明细表。全量字段在 JSON 那份里。"""
    data = audit(canvas_id, include_failed)
    records = data["records"]
    if not records:
        return "（没有快照）"
    lines = ["# 核验清单", "",
             "- 画布：`%s`" % (canvas_id or "-"),
             "- 生成时间：%s" % time.strftime("%Y-%m-%d %H:%M",
                                          time.localtime(data["generated_at"])),
             "- 快照数：%d（%s）" % (data["total"], _counts_text(data["counts"]))]
    if data["lost_files"]:
        lines.append("- **索引有记录但快照文件已丢：%d 条，这份清单不完整**" % data["lost_files"])
    lines.extend(["", "## 模型使用", "",
                  "| 供应商 | 模型 | 条数 |", "| --- | --- | --- |"])
    for row in data["models"]:
        lines.append("| %s | %s | %d |" % (_cell(row["provider"]), _cell(row["model_id"]),
                                          row["count"]))
    lines.extend(["", "## 明细", "",
                  "| 时间 | 单元 | 状态 | 模型 | seed | 秒 | 素材 | 产物 | 快照 |",
                  "| --- | --- | --- | --- | --- | --- | --- | --- | --- |"])
    lines.extend(_detail_line(item) for item in records)
    lines.append("")
    lines.append("> 提示词原文、参数、参考素材指纹与父子谱系在 JSON 那份里；"
                 "任一条可按快照号在原画布「重跑」核对。")
    return "\n".join(lines)
