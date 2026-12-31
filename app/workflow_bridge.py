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


# ---------------- 同步差异预览 / 确认应用 / 回滚 ----------------
# 盲同步（点一下直接覆盖）的问题：用户在 ComfyUI 里改了什么、会不会把参数面板
# 冲掉，点之前完全看不见。这里先把「ComfyUI 那份」与「画布模板」逐节点 diff
# 给前端预览，确认后才应用；应用前把旧工作流+契约快照存 data/comfy_sync_backups，
# 应用后可一键回滚。粘贴 JSON 同步走同一条路（document 参数），是跨域/鉴权
# 挡住内嵌与 userdata 时的替代路径。

BACKUP_DIR = "comfy_sync_backups"


def _is_link(value) -> bool:
    return (isinstance(value, (list, tuple)) and len(value) == 2
            and isinstance(value[0], (str, int)) and isinstance(value[1], int))


def diff_workflows(old: dict, new: dict) -> dict:
    """两份 API 格式工作流的逐节点差异（纯函数，可单测）。"""
    old = old or {}
    new = new or {}
    added, removed, params, links, class_changed = [], [], [], [], []
    for nid in sorted(set(new) - set(old), key=str):
        added.append({"node": str(nid),
                      "class_type": str((new[nid] or {}).get("class_type") or "")})
    for nid in sorted(set(old) - set(new), key=str):
        removed.append({"node": str(nid),
                        "class_type": str((old[nid] or {}).get("class_type") or "")})
    for nid in sorted(set(old) & set(new), key=str):
        o, n = old[nid] or {}, new[nid] or {}
        if str(o.get("class_type") or "") != str(n.get("class_type") or ""):
            class_changed.append({"node": str(nid),
                                  "from": str(o.get("class_type") or ""),
                                  "to": str(n.get("class_type") or "")})
            continue
        o_in, n_in = o.get("inputs") or {}, n.get("inputs") or {}
        for key in sorted(set(o_in) | set(n_in)):
            ov, nv = o_in.get(key), n_in.get(key)
            if ov == nv:
                continue
            row = {"node": str(nid),
                   "class_type": str(n.get("class_type") or ""),
                   "input": key, "from": ov, "to": nv}
            if _is_link(ov) or _is_link(nv):
                links.append(row)
            else:
                params.append(row)
    changed = bool(added or removed or params or links or class_changed)
    return {
        "changed": changed,
        "added_nodes": added, "removed_nodes": removed,
        "class_changed": class_changed,
        "param_changes": params, "link_changes": links,
        "summary": {
            "added": len(added), "removed": len(removed),
            "params": len(params), "links": len(links),
            "class_changed": len(class_changed),
            "old_nodes": len(old), "new_nodes": len(new),
        },
    }


def _incoming_api(name: str, document=None):
    """待同步的那份 API 图：给了 document（粘贴 JSON）就用它，
    否则从 ComfyUI userdata 读回编辑器里保存的那份。"""
    from . import workflow_import, workflow_ui, workflows
    rel = workflows._safe_rel(name)
    if document is not None:
        api, notes = workflow_import.parse_document(document)
        return rel, api, list(notes or []), ""
    row = _read_state().get(rel) or {}
    target = str(row.get("comfy_file") or comfy_name(rel))
    data = comfy_userdata.read(target)
    try:
        info = comfy.object_info()
    except Exception:  # noqa: BLE001
        info = {}
    api, notes = workflow_ui.to_api(data, info)
    return rel, api, list(notes or []), target


def preview_sync(name: str, document=None) -> dict:
    """同步前预览：只读不写。返回 diff + 当前指纹，确认时可核对没被再改。"""
    from . import workflows
    rel, api, notes, target = _incoming_api(name, document)
    if not api:
        from . import workflow_import
        raise workflow_import.ImportFailure("待同步的工作流没有解析出节点")
    # 用磁盘原文比对，不用 workflows.load（它会把模型名本地化，
    # 与 ComfyUI 那份原始名比会冒出一堆假差异）
    from .workflow_paths import path_of
    try:
        current = json.loads(path_of(rel).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        current = workflows.load(rel)
    diff = diff_workflows(current, api)
    entry = _model_row(rel)
    return {
        "ok": True, "workflow": rel, "comfy_file": target,
        "source": "paste" if document is not None else "comfy",
        "in_place": bool(rel.startswith("imported/") and entry.get("id")),
        "model_id": str(entry.get("id") or ""),
        "diff": diff, "notes": notes,
        "editor": comfy_userdata.editor_url(target or None),
    }


def _backup_path(backup_id: str):
    safe = "".join(ch for ch in str(backup_id or "")
                   if ch.isalnum() or ch in "-_")
    if not safe or safe != str(backup_id):
        raise ValueError("非法的 backup_id")
    return config.DATA_DIR / BACKUP_DIR / f"{safe}.json"


def _snapshot(rel: str) -> str:
    """应用前快照旧工作流+契约原文，返回 backup_id。"""
    from .workflow_paths import path_of
    wf_path = path_of(rel)
    cfg_path = wf_path.with_name(wf_path.stem + ".config.json")
    backup_id = (wf_path.stem + "-" + str(int(time.time() * 1000)))
    payload = {
        "backup_id": backup_id, "workflow": rel,
        "created_at": int(time.time()),
        "workflow_text": wf_path.read_text(encoding="utf-8")
        if wf_path.is_file() else "",
        "contract_text": cfg_path.read_text(encoding="utf-8")
        if cfg_path.is_file() else "",
        "created_model_id": "",
    }
    path = _backup_path(backup_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    return backup_id


def apply_sync(name: str, document=None) -> dict:
    """确认后应用：先快照（可回滚），再走既有同步覆盖/新建导入。"""
    from . import workflow_import
    preview = preview_sync(name, document)
    if not preview["diff"]["changed"]:
        return {**preview, "applied": False, "backup_id": "",
                "message": "与画布模板没有差异，无需同步"}
    backup_id = _snapshot(preview["workflow"]) if preview["in_place"] else ""
    if document is not None:
        # 粘贴 JSON 路径：直接按同一身份导入，不经过 userdata
        rel, api, _notes, _t = _incoming_api(name, document)
        entry = _model_row(rel)
        in_place = preview["in_place"]
        title = str(entry.get("label") or rel) if in_place \
            else f"{str(entry.get('label') or rel)}（ComfyUI 改）"
        slug = (str(entry.get("workflow") or rel).split("/")[-1]
                .replace(".json", "")) if in_place else ""
        report = workflow_import.import_workflow(
            api, model_id=str(entry.get("id") or "") if in_place else "",
            title=title, name=slug, overwrite=in_place)
        fresh = report.get("model") or {}
        result = {"ok": True, "workflow": rel, "in_place": in_place,
                  "model_id": str(fresh.get("id") or ""),
                  "nodes": len(api),
                  "message": "已按粘贴的 JSON 同步到画布模板"}
    else:
        result = sync_from_comfy(name)
    if backup_id:
        # 记录新建模型 id（非原地时 backup 为空，这里只补原地信息）
        try:
            path = _backup_path(backup_id)
            payload = json.loads(path.read_text(encoding="utf-8"))
            payload["model_id"] = result.get("model_id") or ""
            path.write_text(json.dumps(payload, ensure_ascii=False),
                            encoding="utf-8")
        except (OSError, ValueError, json.JSONDecodeError):
            pass
    return {**result, "applied": True, "backup_id": backup_id,
            "diff": preview["diff"]}


def rollback_sync(backup_id: str) -> dict:
    """把应用前的快照写回（工作流+契约原文），模板回到同步前。"""
    from .workflow_paths import path_of
    path = _backup_path(backup_id)
    if not path.is_file():
        raise ValueError("找不到这份同步备份（可能已被清理）")
    payload = json.loads(path.read_text(encoding="utf-8"))
    rel = str(payload.get("workflow") or "")
    wf_path = path_of(rel)
    if payload.get("workflow_text"):
        wf_path.parent.mkdir(parents=True, exist_ok=True)
        wf_path.write_text(payload["workflow_text"], encoding="utf-8")
    cfg_path = wf_path.with_name(wf_path.stem + ".config.json")
    if payload.get("contract_text"):
        cfg_path.write_text(payload["contract_text"], encoding="utf-8")
    return {"ok": True, "workflow": rel, "backup_id": backup_id,
            "message": "已回滚到同步前的模板与契约"}
