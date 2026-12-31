# -*- coding: utf-8 -*-
"""画布工具联动：每个工具入口背后到底是哪个应用 / 工作流。

为什么要有这一层
----------------
画布上的「放大图片…」「局部重绘…」「视频高清…」是**入口**，不是模型。以前入口
背后调哪条模板是写在前端代码里的：用户右键只看到一句「放大图片」，不知道它会
调走哪条工作流；想换成自己从 ComfyUI 导进来的那条，也没有地方换。

这里把「入口 → 应用」做成数据：

  - 出厂清单在 `workflows/_spec/tool_links.json`（一条一个槽位，随仓库分发）；
  - 用户的改动落在 `<数据目录>/tool_links.json`（只存被改过的那几个槽位）；
  - 候选不另抄一份名单，直接问目录：kind 在槽位白名单里、且真的声明了对应输入
    槽（`needs`）的应用才列出来 —— 加一个应用不用回来补白名单。

两条硬规矩
----------
1. **解析失败要如实说**。用户绑的应用被删/被隐藏时，这里返回 `missing`，界面显示
   「这个应用找不到了，请重选」，不静默换回默认值（换了就等于悄悄跑另一条链路）。
2. **参数只递声明过的**。槽位问「目标长边」时，只有应用的目录行里真声明了那个
   参数才把它带进请求；没声明就不问、也不传（执行器对未知参数是 400，不是忽略）。

三样东西也归这条链路管：档位有两种（长边像素 / 倍数枚举，倍数档原样递给应用，
不做数字转换）；每条槽位可以钉执行渠道（远程 GPU 也是渠道里的一个执行端）；
用户能自己加槽位。校验与增删改在 `tool_links_custom`，按渠道体检在
`tool_links_health`，档位与分组的派生在 `tool_links_tiers`。
"""
from __future__ import annotations

import json
import os
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Optional

from fastapi import APIRouter, Body, HTTPException

from . import diag

SCHEMA = "tool-links/v1"
_SPEC_NAME = "tool_links.json"
_USER_NAME = "tool_links.json"
_LOCK = threading.Lock()

router = APIRouter()


# ------------------------------------------------------------------ 读写

def spec_path() -> Path:
    from . import config

    return Path(config.WORKFLOW_DIR) / "_spec" / _SPEC_NAME


def user_path() -> Path:
    from . import config

    return Path(getattr(config, "TOOL_LINKS_FILE", Path(config.DATA_DIR) / _USER_NAME))


def _read(path: Path) -> dict:
    if not path.is_file():
        return {}
    try:
        with open(path, "r", encoding="utf-8") as handle:
            raw = json.load(handle) or {}
    except (OSError, json.JSONDecodeError) as exc:
        diag.note("tool_links.read", exc, str(path))
        return {}
    return raw if isinstance(raw, dict) else {}


def spec() -> dict:
    raw = _read(spec_path())
    if not raw:
        return {"schema": SCHEMA, "slots": []}
    return raw


def user_doc() -> dict:
    """用户文件整份（三个小节：`slots` 绑定 / `channels` 渠道 / `custom` 自定义槽位）。

    整份读写而不是只换 `slots`：改一条绑定时另两个小节必须原样留着 —— 用户的自定义
    工具与渠道钉选不能因为改了一条绑定就消失。
    """
    return _read(user_path())


def save_doc(doc: dict) -> None:
    path = user_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {**doc, "schema": SCHEMA, "updated_at": int(time.time())}
    fd, tmp = tempfile.mkstemp(prefix=".tool_links-", suffix=".json", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def update_doc(mutate) -> dict:
    """锁内读出用户文件 → 交给 mutate 改 → 原子写回，返回最新 payload。

    绑定 / 渠道 / 自定义槽位三处共用这一个入口：谁都不自己开锁、不自己写文件，
    也就不会互相把对方的小节覆盖掉。
    """
    with _LOCK:
        doc = user_doc()
        mutate(doc)
        save_doc(doc)
    return payload()


def _section(name: str) -> dict:
    rows = user_doc().get(name)
    return {str(k): str(v or "") for k, v in rows.items()} if isinstance(rows, dict) else {}


def overrides() -> dict:
    """用户改动：`{"slots": {"image.upscale": "custom/my-upscaler"}}`。

    空字符串是**有意义的**：它表示用户主动把这条入口关掉（例如不想让画布上出现
    「视频高清」），与「没改过、跟随出厂默认」区分开。所以这里不删键。
    """
    return _section("slots")


def channel_overrides() -> dict:
    """每条槽位钉的执行渠道：`{"image.upscale": "ch-remote"}`；空串 / 没有 = 跟随画布。"""
    return _section("channels")


def custom_slots() -> list[dict]:
    """用户自己加的槽位（校验与清洗在 `tool_links_custom`）。"""
    from . import tool_links_slots

    return tool_links_slots.clean(user_doc().get("custom"))


# ------------------------------------------------------------------ 目录

def slots() -> list[dict]:
    """全部槽位：出厂清单在前，用户自定义的在后（`custom` 标记区分）。"""
    rows = spec().get("slots")
    out = []
    for row in (rows if isinstance(rows, list) else []):
        if not isinstance(row, dict):
            continue
        slot_id = str(row.get("id") or "").strip()
        if not slot_id:
            continue
        out.append({**row, "id": slot_id, "custom": False})
    out.extend({**row, "custom": True} for row in custom_slots())
    return out


def slot(slot_id: str) -> Optional[dict]:
    wanted = str(slot_id or "").strip()
    for row in slots():
        if row["id"] == wanted:
            return row
    return None


def _app_row(app_id: str) -> Optional[dict]:
    if not app_id:
        return None
    from . import gen_catalog

    try:
        return gen_catalog.model(app_id)
    except Exception as exc:  # noqa: BLE001 - 目录坏了不该让设置页 500
        diag.note("tool_links.model", exc, app_id)
        return None


def _slots_of(row: dict, accept: str) -> list[str]:
    """应用能吃这种素材的槽名。三个来源按可信度排：契约 inputs → 能力画像 roles → 只有 max。

    为什么不能只看 inputs：H3 系列模板的 inputs 只写了 `max: 3`（槽名在契约里按
    `ref_video_{i}` 批量生成），roles 才是那份真实槽名表。只看 inputs 会得到空列表，
    于是「能不能当视频放大用」被误判成不能。
    """
    inputs = row.get("inputs") if isinstance(row.get("inputs"), dict) else {}
    bucket = "videos" if accept == "video" else "images"
    item = inputs.get(bucket) if isinstance(inputs.get(bucket), dict) else {}
    raw = item.get("slots") if isinstance(item.get("slots"), list) else []
    out = [str(x) for x in raw if str(x)]
    if not out:
        caps = row.get("capabilities") if isinstance(row.get("capabilities"), dict) else {}
        roles = caps.get("roles") if isinstance(caps.get("roles"), dict) else {}
        # roles 的键是单数（video / image / audio），inputs 的桶是复数；
        # 图片还有一档 subject（H3 把参考图写在 subject 里），同样算图片槽。
        role_keys = [bucket[:-1]] + (["subject"] if bucket == "images" else [])
        for role_key in role_keys:
            named = roles.get(role_key) if isinstance(roles.get(role_key), list) else []
            out = [str(x) for x in named if str(x)]
            if out:
                break
    if not out and item.get("max"):
        # 老条目只写了 max 没写槽名：仍算「能吃这种素材」，槽名交给执行器按契约推
        out = [""]
    return out


def _ref_slot(row: dict, accept: str) -> str:
    """素材落到哪个槽：契约声明了 roles.source 就用它，否则取该类型的第一个槽。"""
    caps = row.get("capabilities") if isinstance(row.get("capabilities"), dict) else {}
    roles = caps.get("roles") if isinstance(caps.get("roles"), dict) else {}
    source = roles.get("source") if isinstance(roles.get("source"), list) else []
    first_role = str(source[0]) if source else ""
    found = _slots_of(row, accept)
    if first_role and (first_role in found or not found):
        return first_role
    return found[0] if found else ""


def _accepts(row: dict, slot_row: dict) -> tuple[bool, str]:
    """这条应用能不能干这个槽位的活。返回 (能不能, 不能的理由)。"""
    if not isinstance(row, dict):
        return False, "应用不存在"
    if row.get("enabled") is False:
        return False, "应用已停用"
    accept = "video" if slot_row.get("accept") == "video" else "image"
    if row.get("provider") == "native":
        key = row["id"].split("/")[-1]
        slot = slot_row.get("id", "")
        expected = {"image.inpaint": "paint", "image.remove": "erase", "image.outpaint": "expand"}
        if slot in expected and key != expected[slot]:
            return False, "请选择对应的独立编辑模型"
        # 独立超分与内置 RelayVSR / SeedVR2 同技术，混进候选等于同款列两遍（且它没有槽位档位）
        if slot.endswith(".upscale"):
            return False, "超分槽位只列画布工作流"
    kinds = [str(k) for k in (slot_row.get("kinds") or []) if str(k)]
    if kinds and str(row.get("kind") or "") not in kinds:
        return False, f"输出类型不匹配（需要 {'/'.join(kinds)}）"
    needs = slot_row.get("needs") if isinstance(slot_row.get("needs"), dict) else {}
    want = int(needs.get("videos" if accept == "video" else "images") or 1)
    have = _slots_of(row, accept)
    if len(have) < want:
        return False, ("需要能接视频输入" if accept == "video" else f"需要 {want} 个图片输入")
    return True, ""


def options(slot_row: dict) -> list[dict]:
    """候选应用：问目录，不另抄名单。顺序按目录原序（默认项/内置在前，导入的在后）。"""
    from . import gen_catalog

    out: list[dict] = []
    try:
        rows = gen_catalog.models()
    except Exception as exc:  # noqa: BLE001
        diag.note("tool_links.models", exc, slot_row.get("id"))
        return out
    for row in rows:
        ok, _why = _accepts(row, slot_row)
        if not ok:
            continue
        out.append({
            "id": str(row.get("id") or ""),
            "label": str(row.get("label") or row.get("id") or ""),
            "kind": str(row.get("kind") or ""),
            "provider": str(row.get("provider") or ""),
            # 显示名走厂商口径：界面要回答「这是谁家的应用」，不是「执行端 id 叫什么」
            "provider_label": gen_catalog.vendor_label(str(row.get("provider") or "")),
            "source_kind": str(row.get("source_kind") or ""),
        })
    return out


# ------------------------------------------------------------------ 解析

# 档位/分组模块（tool_links_tiers）要的三个判据，由这里注入 —— 反向 import 会成环
_TIER_LINKS = {"accepts": _accepts, "ref_slot": _ref_slot, "app_row": _app_row}


def resolve(slot_row: dict, user_rows: Optional[dict] = None,
            user_channels: Optional[dict] = None) -> dict:
    """某个槽位现在的绑定，连同「跑起来需要的配方」一起给前端。"""
    slot_id = str(slot_row.get("id") or "")
    user = overrides() if user_rows is None else user_rows
    pinned = channel_overrides() if user_channels is None else user_channels
    default = str(slot_row.get("default") or "")
    if slot_id in user:
        app_id, source = user[slot_id], "user"
    else:
        app_id, source = default, "default"
    row = _app_row(app_id)
    accept = "video" if slot_row.get("accept") == "video" else "image"
    params = row.get("params") if isinstance((row or {}).get("params"), dict) else {}
    from . import gen_catalog
    from .tool_links_tiers import candidates, default_group, tiers_of

    kind, tier_param, values, tier_labels = tiers_of(slot_row, params)
    return {
        "id": slot_id,
        "label": str(slot_row.get("label") or slot_id),
        "entry": str(slot_row.get("entry") or ""),
        "group": str(slot_row.get("group") or default_group(slot_row)),
        "tip": str(slot_row.get("tip") or ""),
        "custom": bool(slot_row.get("custom")),
        "accept": accept,
        "default": default,
        "source": source,
        "app": {
            "id": app_id,
            "label": str((row or {}).get("label") or app_id),
            "kind": str((row or {}).get("kind") or ""),
            "provider": str((row or {}).get("provider") or ""),
            "provider_label": gen_catalog.vendor_label(str((row or {}).get("provider") or "")),
            "source_kind": str((row or {}).get("source_kind") or ""),
            # 一句「这条工作流干什么」：菜单先按工作流选，用户要知道它们差在哪
            "note": str((row or {}).get("note") or ""),
            # 工作流文件：失败卡「AI 诊断」要把它一起说出来
            "workflow": str((row or {}).get("workflow") or ""),
        } if app_id else None,
        # 未绑定 = 这条入口出厂就没有实现（视频高清）；missing = 绑过但应用没了
        "bound": bool(app_id),
        "missing": bool(app_id) and row is None,
        "ref_slot": _ref_slot(row or {}, accept),
        # 只有应用真声明了这个参数才问档位、才把值带进请求
        "tiers": values,
        "tiers_kind": kind if values else "",
        "tiers_param": tier_param,
        # 值→中文名：菜单直接写应用声明里的「2 倍」，不再由前端按 '×'+数字 拼
        "tier_labels": tier_labels if values else {},
        # 这条入口**现在能用**的全部工作流（菜单一级按它摊开）：绑定只决定谁排最前。
        # 未绑定的入口不给候选 —— 那是「出厂就没有实现」，列出来等于假入口。
        "candidates": candidates(slot_row, app_id, _TIER_LINKS) if app_id else [],
        # 空串 = 跟随画布节点钉的那台；`any` = 随机可用；其它 = 指定渠道 id
        "channel": str(pinned.get(slot_id) or ""),
        "needs_prompt": "prompt" in params,
    }


def payload() -> dict:
    from . import workflow_registry

    user = overrides()
    pinned = channel_overrides()
    try:
        hidden = workflow_registry.hidden_ids()
    except Exception:  # noqa: BLE001 - 隐藏清单读不到不该让设置页打不开
        hidden = set()
    rows = []
    for slot_row in slots():
        item = resolve(slot_row, user, pinned)
        opts = options(slot_row)
        app = item.get("app") or {}
        issue = ""
        if app.get("id"):
            if all(o["id"] != app["id"] for o in opts):
                # 当前绑定必须出现在候选里：应用被隐藏 / 已被删时，用户要看得见「现在
                # 指的是它」才能决定是恢复显示还是换一个，而不是下拉框里空着一个值。
                issue = "已在应用库里隐藏" if app["id"] in hidden else "不再满足这条入口的要求"
                opts.insert(0, {
                    "id": app["id"], "label": app.get("label") or app["id"],
                    "kind": app.get("kind") or "", "provider": app.get("provider") or "",
                    "provider_label": app.get("provider_label") or "",
                    "source_kind": app.get("source_kind") or "",
                    "unavailable": issue,
                })
            app["unavailable"] = issue
        item["options"] = opts
        rows.append(item)
    return {"schema": SCHEMA, "slots": rows, "updated_at": int(time.time())}


def set_binding(slot_id: str, app_id: str) -> dict:
    """改一条绑定。app_id 传空串 = 关掉这条入口（视频高清默认就是这样）。"""
    slot_row = slot(slot_id)
    if not slot_row:
        raise HTTPException(status_code=404, detail=f"没有这个工具槽位：{slot_id}")
    wanted = str(app_id or "").strip()
    if wanted:
        row = _app_row(wanted)
        if row is None:
            raise HTTPException(status_code=400, detail=f"目录里没有这个应用：{wanted}")
        ok, why = _accepts(row, slot_row)
        if not ok:
            raise HTTPException(status_code=400,
                                detail=f"「{row.get('label') or wanted}」不能当「{slot_row.get('label')}」用：{why}")
    def mutate(doc: dict) -> None:
        block = doc.get("slots") if isinstance(doc.get("slots"), dict) else {}
        rows = {str(k): str(v or "") for k, v in block.items()}
        if wanted == str(slot_row.get("default") or ""):
            # 选回出厂那条（包括「出厂本来就不绑定」的槽位）＝ 不留覆盖，跟随清单
            rows.pop(slot_id, None)
        else:
            rows[slot_id] = wanted
        doc["slots"] = rows

    return update_doc(mutate)


# ------------------------------------------------------------------ 接口

@router.get("/api/tool-links")
def get_tool_links():
    """全部槽位 + 当前绑定 + 候选。画布启动时取一次，设置页每次打开重取。"""
    return payload()


@router.post("/api/tool-links")
def post_tool_link(payload_body: dict = Body(default={})):
    body = payload_body or {}
    slot_id = str(body.get("slot") or "").strip()
    if not slot_id:
        raise HTTPException(status_code=400, detail="缺少 slot")
    return set_binding(slot_id, str(body.get("app") or ""))
