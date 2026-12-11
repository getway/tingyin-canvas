"""把「能力不该有的参数」从已登记型号里裁掉（连请求体里的引用一起）。

为什么需要这个脚本：早期目录批量采纳不看产物类别，文本向量化 / 语音合成 / 3D
生成这些型号全被套了视频模板，于是界面上长出「画面比例 / 清晰度 / 时长 / AI 水印」，
请求体里也带着 `resolution` / `ratio` / `duration` —— 端点未必收，收下也不生效。
用户看到的是「界面上的旋钮没人理」。

判据不另写一套：`param_standard.json.scenes` 已经声明了每个动作允许出现在「通用参数」
里的标准字段（`audio.tts` = duration/seed，`text.chat` = 空）。这里就用它，
**与参数面板同源**——面板认为不该进通用段的，数据里就不该有。

注意两件事：
  1. 只裁「非图片 / 非视频」的型号。图片/视频型号的参数由 `param_audit` 的 A~F 管，
     这里不动，避免把一个能跑的契约改坏。
  2. **不改协议端点**：方舟的 3D 生成也走 `/contents/generations/tasks`（同一套内容
     生成任务），端点对不对得看厂商文档，不是这条脚本能推的。脚本只报告「族不符」，
     让用户决定是补契约还是停用。

用法：
    python scripts/param_realign.py            # 预演
    python scripts/param_realign.py --apply    # 落盘（自动备份）
"""
from __future__ import annotations

import argparse
import copy
import json
import shutil
import sys
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app import param_panel, param_std, provider_store  # noqa: E402

VIDEO_PATHS = ("/contents/generations/tasks", "/videos", "/video/generations")
IMAGE_PATHS = ("/images/generations", "/image/generations")
# 本平台没有「3D / 向量化」这两类产物：重建协议改变不了「没地方放结果」，
# 只提示用户去停用。
NO_OUTPUT = ("embedding", "seed3d", "hitem3d", "hyper3d")


def _ops(row: dict) -> list[str]:
    return [str(op) for op in ((row.get("capabilities") or {}).get("ops") or [])]


def _family(row: dict) -> str:
    for op in _ops(row):
        head = op.split(".")[0]
        if head in ("image", "video", "audio", "text"):
            return head
    return str(row.get("capability") or "")


def _path_of(row: dict) -> str:
    return str(((row.get("protocol") or {}).get("submit") or {}).get("path") or "")


def _allowed(cap: str, ops: list[str]) -> set[str]:
    """这类产物允许进「通用参数」的标准字段（来自 scenes，与面板同源）。"""
    out: set[str] = set()
    for op in ops:
        out |= param_panel._scene_facets(cap, [{"op": op}], op)
    return out


def _drop_names(row: dict) -> tuple[list[str], set[str]]:
    """该裁掉的参数名，以及它们对应的占位符键。"""
    cap = _family(row)
    if cap in ("image", "video"):
        return [], set()
    allowed = _allowed(cap, _ops(row))
    drop = []
    for name in (row.get("params") or {}):
        if str(name) == "prompt":
            continue
        facet = param_std.facet_of(cap, str(name)) or {}
        if str(facet.get("id") or "") in allowed:
            continue
        drop.append(str(name))
    return drop, set(drop)


def _strip(node, dropped: set[str]):
    """从请求体模板里去掉引用已删参数的字段（含 `$each` 里的嵌套项）。"""
    if isinstance(node, dict):
        out = {}
        for key, value in node.items():
            if isinstance(value, str) and _refers(value, dropped):
                continue
            if isinstance(value, dict) and isinstance(value.get("$each"), str):
                cleaned = _strip(value, dropped)
                if cleaned is None:
                    continue
            cleaned = _strip(value, dropped)
            if cleaned is not None:
                out[key] = cleaned
        return out
    if isinstance(node, list):
        out = []
        for item in node:
            cleaned = _strip(item, dropped)
            if cleaned is not None:
                out.append(cleaned)
        return out
    if isinstance(node, str):
        return node
    return node


def _refers(text: str, names: set[str]) -> bool:
    import re

    return any(re.search(r"\{\{\s*params\.%s\s*\}\}" % re.escape(name), text)
               for name in names)


def _mismatch(row: dict) -> str:
    family, path = _family(row), _path_of(row)
    if not family or not path:
        return ""
    if family in ("text", "audio", "image") and path.startswith(VIDEO_PATHS):
        return f"{family} 型号挂着视频端点"
    if family == "video" and path.startswith(IMAGE_PATHS):
        return "video 型号挂着生图端点"
    return ""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true", help="真写盘（默认只预演）")
    args = ap.parse_args()

    rows = provider_store.models()
    todo = []
    for row in rows:
        drop, names = _drop_names(row)
        if drop:
            todo.append((row, drop, names))
    if not todo:
        print("没有能力错配的参数")
        return 0

    backup = None
    if args.apply:
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        backup = ROOT / "data" / f"_backup-providers-{stamp}.json"
        shutil.copy2(ROOT / "data" / "providers.json", backup)

    changed = 0
    for row, drop, names in sorted(todo, key=lambda item: str(item[0].get("id"))):
        mid = str(row.get("id") or "")
        params = {k: v for k, v in (row.get("params") or {}).items() if k not in names}
        proto = _strip(copy.deepcopy(row.get("protocol") or {}), names)
        note = ""
        if _mismatch(row):
            note += f"；{_mismatch(row)}"
        if any(word in mid for word in NO_OUTPUT):
            note += "；本平台没有这类产物（建议停用）"
        print(f"[{'裁' if args.apply else '将裁'}] {mid} ({_family(row)}) 删 {drop}"
              f"，保留 {sorted(params)}{note}")
        if args.apply:
            provider_store.upsert_model({**row, "provider": row.get("provider"),
                                         "protocol": proto, "params": params})
            changed += 1

    print(f"\n共 {len(todo)} 条，已改 {changed} 条"
          + (f"；备份 {backup.relative_to(ROOT).as_posix()}" if backup else "（预演，未写盘）"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
