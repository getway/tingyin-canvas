# -*- coding: utf-8 -*-
"""平台 ↔ ComfyUI 编辑器的双向通道。

平台内部一律用 API 格式（能直接喂 `/prompt`），ComfyUI 编辑器用保存格式（带坐标和
控件数组）。互通要解决的就是这两份 JSON 的来回走：

  导出 → 把平台的工作流翻成编辑器认的格式（`workflow_to_ui`），写进它的工作流列表
       （`comfy_userdata`）。用户在 ComfyUI 里双击就能打开、能跑、能改。
  打开 → 给前端一个编辑器地址，在新标签里改。
  取回 → 读到改动后翻回 API 格式（`workflow_ui.to_api`），按同一个 model_id 覆盖导入。

为什么用「写进它的工作流列表」而不是「给个下载链接」：用户在浏览器里点了保存，
文件落在 ComfyUI 自己的 userdata 目录里，我们下一次读得到；下载到磁盘再手动拖回去
就不成闭环了。

同步的身份：`imported/` 的工作流原地覆盖；`canvas/` 是随版本分发的只读模板，
改完取回时**新建**一条导入，不覆盖原模板 —— 不然升级一次模板就把用户的改动冲掉。
"""
from __future__ import annotations

import json
import time

from . import comfy, comfy_userdata, config, workflow_to_ui

# 写进 ComfyUI 的文件统一加前缀：用户在它的工作流列表里一眼能认出哪些是平台来的，
# 也避免和手写工作流撞名。
PREFIX = "LTV_"
STATE_FILE = "comfy_bridge.json"


def comfy_name(name: str) -> str:
    """平台工作流名 → 写进 ComfyUI 的文件名（含 .json）。

    保留中文（ComfyUI 的 userdata 吃 URL 编码的 UTF-8），只清掉会破坏文件名的字符。
    """
    return PREFIX + workflow_to_ui.slug_of(name) + ".json"


def _state_path():
    return config.DATA_DIR / STATE_FILE


def _read_state() -> dict:
    try:
        data = json.loads(_state_path().read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def _write_state(state: dict) -> None:
    path = _state_path()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(state, ensure_ascii=False, indent=1), encoding="utf-8")
        tmp.replace(path)
    except OSError:
        # 状态写不进去不该让导出失败：文件已经在 ComfyUI 里了，最坏是下次要手动指定
        pass


def _model_row(workflow_name: str) -> dict:
    """目录里登记这条工作流的那一行（拿 model_id / 标题 / slug 用）。"""
    from . import gen_catalog
    try:
        rows = gen_catalog.models()
    except Exception:  # noqa: BLE001 - 目录读不出来就当成「没登记」
        return {}
    for row in rows or []:
        if str(row.get("workflow") or "") == workflow_name:
            return row
    return {}


def status(name: str) -> dict:
    """导出过没有、ComfyUI 那边改过没有。

    判「改过」用内容指纹而不是时间：在 ComfyUI 里点开顺手 Ctrl+S 是常事，
    按 mtime 会一直提示「有新改动」。
    """
    from . import workflows
    rel = workflows._safe_rel(name)
    row = _read_state().get(rel) or {}
    target = str(row.get("comfy_file") or comfy_name(rel))
    try:
        fingerprint = comfy_userdata.fingerprint(target)
    except Exception as exc:  # noqa: BLE001 - 连不上就如实说，别假装没改动
        return {"ok": False, "detail": f"连不上 ComfyUI：{exc}", "workflow": rel,
                "comfy_file": target, "exported": bool(row), "changed": False,
                "editor": ""}
    return {
        "ok": True,
        "workflow": rel,
        "comfy_file": target,
        "exported": bool(row),
        "exists": bool(fingerprint),
        "changed": bool(fingerprint) and fingerprint != str(row.get("hash") or ""),
        "editor": comfy_userdata.editor_url(target if fingerprint else None),
        "exported_at": int(row.get("exported_at") or 0),
    }


def export_to_comfy(name: str) -> dict:
    """把平台工作流翻成编辑器格式，写进 ComfyUI 的工作流列表。"""
    from . import workflows
    rel = workflows._safe_rel(name)
    workflow = workflows.load(rel)
    ui, notes = workflow_to_ui.to_ui(workflow, title=rel)
    target = comfy_name(rel)
    saved = comfy_userdata.write(target, ui)
    fingerprint = comfy_userdata.fingerprint(saved)
    # 顶到侧栏「收藏」里。这一步失败不算导出失败 —— 文件已经写好了，
    # 用户手动在列表里也能找到，别为了排序把一个成功的写入报成错误。
    try:
        favorited = comfy_userdata.add_bookmark(saved)
    except Exception:  # noqa: BLE001
        favorited = False
    row = _model_row(rel)
    state = _read_state()
    state[rel] = {
        "comfy_file": saved,
        "hash": fingerprint,
        "exported_at": int(time.time()),
        "model_id": str(row.get("id") or ""),
        "slug": str(row.get("workflow") or rel).split("/")[-1].replace(".json", ""),
        "label": str(row.get("label") or rel),
    }
    _write_state(state)
    return {
        "ok": True,
        "workflow": rel,
        "comfy_file": saved,
        "hash": fingerprint,
        "editor": comfy_userdata.editor_url(saved),
        "favorited": favorited,
        "nodes": len(ui.get("nodes") or []),
        "links": len(ui.get("links") or []),
        "notes": notes,
        "message": f"已写入 ComfyUI 的工作流列表：{saved}。在 ComfyUI 里打开它就能改，"
                   f"改完回来点「取回修改」。",
    }


def sync_from_comfy(name: str) -> dict:
    """读回 ComfyUI 里的改动，翻成 API 格式重新导入。

    `imported/` 的工作流原地覆盖（同一个 model_id、同一个 slug）；
    其余（内置模板）新建一条导入 —— 内置模板随版本分发，覆盖它等于下次升级就丢改动。
    """
    from . import workflow_import, workflow_ui, workflows
    rel = workflows._safe_rel(name)
    state = _read_state()
    row = state.get(rel) or {}
    target = str(row.get("comfy_file") or comfy_name(rel))
    data = comfy_userdata.read(target)
    try:
        info = comfy.object_info()
    except Exception:  # noqa: BLE001 - 拿不到节点表也能转，只是控件位置可能退化
        info = {}
    api, notes = workflow_ui.to_api(data, info)
    if not api:
        raise workflow_import.ImportFailure(
            f"ComfyUI 里的 {target} 没有解析出节点，可能被清空了")

    entry = _model_row(rel)
    in_place = rel.startswith("imported/") and bool(entry.get("id"))
    if in_place:
        model_id = str(entry.get("id") or "")
        title = str(entry.get("label") or rel)
        slug = str(entry.get("workflow") or rel).split("/")[-1].replace(".json", "")
    else:
        model_id = ""
        title = f"{str(entry.get('label') or rel)}（ComfyUI 改）"
        slug = ""
    report = workflow_import.import_workflow(
        api, model_id=model_id, title=title, name=slug, overwrite=in_place)

    fingerprint = comfy_userdata.fingerprint(target)
    state[rel] = {**row, "hash": fingerprint, "synced_at": int(time.time()),
                  "model_id": str((report.get("model") or {}).get("id") or model_id),
                  "slug": str((report.get("model") or {}).get("workflow") or "").split("/")[-1].replace(".json", ""),
                  "label": title}
    _write_state(state)
    fresh = report.get("model") or {}
    return {
        "ok": True,
        "workflow": rel,
        "comfy_file": target,
        "model_id": str(fresh.get("id") or ""),
        "in_place": in_place,
        "nodes": len(api),
        "notes": list(notes or []) + list(report.get("notes") or []),
        "message": ("已按 ComfyUI 里的改动更新了这条工作流"
                    if in_place else
                    f"已把 ComfyUI 里的改动接成新的一条导入：{fresh.get('label') or title}"),
    }
