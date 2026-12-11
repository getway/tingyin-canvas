# -*- coding: utf-8 -*-
"""统一参数面板（`param-panel/v1`）：应用页 / 画布节点卡共用的一份字段清单。

为什么要这一层
--------------
第三方型号是照各家文档抄字段名登记的，同一个旋钮在几个包里就是几种写法：

    zzai: resolution（清晰度，自由文本）+ ratio + seconds
    ark : aspect_ratio + tier + duration + seed + watermark
    本地: resolution（像素表）/ width+height / megapixels

后果不是「参数不规范」这么轻：`ratio` 不在 `aspect_ratio` 的判定里、`seconds` 不在
`duration` 的判定里，于是同一个「比例」在应用页落进「通用参数」、在画布落进
「自定义参数」；同一条视频型号在一页上有「时长」胶囊、在另一页只是一只空输入框。
用户看到的是「每个界面都不一样」。

这一层只做三件事，**不改提交值、不改线上类型**（字段名原样带出去）：

1. **归名**：`aspect_ratio`/`ratio` → 比例；`seconds`/`duration`/`duration_seconds`
   → 时长；`n`/`batch_size`/`count` → 数量；`resolution` 按声明形状分派（像素表 =
   尺寸入口，`480p/1080p` = 清晰度档）。归名表是数据（`param_standard.json.aliases`）。
2. **分场景**：动作（`ops.OPS`）决定这一屏该有哪些标准字段
   （`param_standard.json.scenes`）。语音合成不该出现「画面比例 / 清晰度」——那是从
   视频模板抄来的能力错配，一律落回自定义。
3. **分段**：命中场景标准面的进「通用参数」，其余（`output_format` / `watermark` /
   `sequential` / 厂商私有开关）进「自定义参数」；两段的顺序、中文名、控件角色全站一份。

出口只有一个：`build()` 把目录行算成 `param_panel` 挂在 `/api/gen/models` 每条上，
两个前端都按它排字段。各自的 `STANDARD_PARAMS` 退成**兜底**（本地模板那些面板没登记的
`megapixels` / `steps` / `cfg`），不再拿它当「谁算通用参数」的第一判据。
"""
from __future__ import annotations

import re
from typing import Any

from . import gen_standard, ops as ops_def

SCHEMA = "param-panel/v1"

MEDIA_TYPES = frozenset({"image", "audio", "video", "file", "slot"})
# 像素表（一个值装「比例 × 清晰度」）的形状判定。档位值不再用正则列举：各家写法
# 从 `480p` / `1k` 到中文「自动 / 高清」都有（豆包 2.5 就是 自动 / 720p / 1080p），
# 列不完，列漏一个就把整块画质打回「自定义」。
SIZE_RE = re.compile(r"^\d{2,5}\s*[x×]\s*\d{2,5}$", re.I)

# 标准字段的唯一顺序 —— 全站一份。同一颗旋钮在应用页、画布节点卡、接入页都排同一行，
# 不再按「这个包作者怎么写的」排（那才会同一个模型两页两种顺序）。
ORDER = ("prompt", "negative_prompt", "ratio", "tier", "size", "duration",
         "count", "seed")
ROLE = {"prompt": "prompt", "negative_prompt": "text", "ratio": "ratio",
        "tier": "tier", "size": "size", "duration": "duration",
        "count": "count", "seed": "seed"}
# 分段的固定标题：前端不再各写一份文案，改名字只改这里。
GROUPS = ({"id": "standard", "label": "通用参数"},
          {"id": "custom", "label": "自定义参数"})


# ---------------------------------------------------------------- 基础读取

def kind_of(row: dict) -> str:
    """产物类别（facets 的分区键）。`kind` 是细分值，`capability` 才是分类。"""
    cap = str(row.get("capability") or "").strip().lower()
    if cap == "multimodal":
        return "image"          # 多模态型号的生成面按图片算，对话不在这层
    if cap in ("image", "video", "audio", "text"):
        return cap
    kind = str(row.get("output_kind") or row.get("kind") or "").strip().lower()
    if kind.startswith("video"):
        return "video"
    if kind == "audio":
        return "audio"
    if kind == "text":
        return "text"
    return "image"


def scenes_of(row: dict) -> list[dict]:
    """这条型号能做什么（动作 = 场景）。声明优先，没声明才按分类推导。"""
    names = ops_def.normalize(row.get("ops") or (row.get("capabilities") or {}).get("ops"))
    declared = bool(names)
    if not names:
        names = ops_def.derive(str(row.get("capability") or ""),
                               str(row.get("purpose") or ""))
    return [{"op": name, "label": ops_def.label_of(name), "declared": declared}
            for name in names]


def _decls(row: dict) -> dict[str, dict]:
    params = row.get("params")
    if not isinstance(params, dict):
        return {}
    return {str(key): (val if isinstance(val, dict) else {}) for key, val in params.items()}


def _aliases() -> dict[str, str]:
    """标准面里的同义写法（数据：`param_standard.json.aliases`）。"""
    table = gen_standard.spec().get("aliases") or {}
    out = {str(key): str(val) for key, val in table.items() if isinstance(val, str)}
    # 兜底：标准面文件被换掉/缺段时也不至于把所有参数都判成自定义。
    out.setdefault("aspect_ratio", "ratio")
    out.setdefault("duration_seconds", "duration")
    return out


def _skip_names(row: dict, extra: Any = None) -> set[str]:
    """不进参数区的名字：素材槽（归上传区）与设计器藏起来的（画布胶囊接管）。

    `extra` 是调用方补的单值素材槽（`workflow_spec.single_vars()`：first_frame 这类
    在 params 里是 text，但归上传区），不在这里读那份规格 —— 本模块只做纯数据。
    """
    out = {"prompt"}
    for decl in (row.get("inputs") or {}).values():
        if isinstance(decl, dict):
            out.update(str(name) for name in (decl.get("slots") or []))
    panel = row.get("panel")
    if isinstance(panel, dict):
        out.update(str(name) for name in (panel.get("hidden") or []))
    out.update(str(name) for name in (extra or ()))
    return out


def _option_value(opt: Any) -> str:
    if isinstance(opt, dict):
        return str(opt.get("value") if opt.get("value") is not None else "")
    return str(opt if opt is not None else "")


def _resolution_role(decl: dict) -> str:
    """`resolution` 到底是「尺寸入口」还是「清晰度档」。

    判据只看声明形状，不看模型名：选项带 `aspect_value` / `pixels` / `tier`，或选项
    值本身是 `1024x1024` → 一个值装「比例 × 清晰度」，归尺寸入口（画布有专门那张卡）；
    其余（`480p` / `1k` / `自动` / 自由文本 hint）→ 它就是清晰度档。
    判错的代价很实：当成尺寸入口会摆出 24 个像素格子，当成清晰度档则那张卡整块消失。

    为什么不再「既不是像素也不是已知档位就返回空」：这个键的语义只有这两种，第三种
    归给自定义只会让同一颗画质旋钮在豆包落自定义、在别家落通用段——两页分叉正是要
    消灭的东西。档位值写法各家不一（`1k` / `1K` / `480p` / `自动` / `高清`），列不完。
    """
    options = decl.get("options") or []
    for opt in options:
        if isinstance(opt, dict) and (opt.get("aspect_value") or opt.get("pixels")
                                      or opt.get("tier")):
            return "size"
    values = [value for value in (_option_value(opt) for opt in options) if value]
    if values and any(SIZE_RE.match(value) for value in values):
        return "size"
    return "tier"


def _scene_facets(kind: str, scenes: list[dict], op: str) -> set[str]:
    """场景 → 允许出现在「通用参数」里的标准字段。

    给了 `op` 就只要这一个动作的；没给取全部声明动作的并集（型号同时会文生与图生时，
    比例/时长对两者都成立，不该因为默认落在第一个动作就少一颗旋钮）。
    """
    table = gen_standard.spec().get("scenes") or {}
    wanted = [op] if op else [str(item.get("op")) for item in scenes]
    out: set[str] = set()
    seen = False
    for name in wanted:
        entry = table.get(str(name))
        if not isinstance(entry, dict):
            continue
        seen = True
        out.update(str(fid) for fid in (entry.get("facets") or []))
    if seen:
        return out
    # 场景表缺这条动作（新动作还没登记）时退回「这类产物的全部标准字段」：
    # 宁可多摆一颗标准旋钮，也别把整屏仪表盘打回自定义。
    if kind == "text":
        return set()
    return {str(facet.get("id")) for facet in gen_standard.facets(kind)}


def _facet_label(facet: dict, fid: str) -> str:
    label = str(facet.get("label") or "")
    unit = str(facet.get("unit") or "").strip()
    if unit and fid == "duration":
        return f"{label}（{unit}）"[:60]
    return label[:60]


# ---------------------------------------------------------------- 字段归类

def _classify(kind: str, name: str, decl: dict, ctx: dict) -> tuple[str, str]:
    """(facet, role)：归到哪个标准字段、前端该给什么控件。"""
    if name == "resolution":
        role = ctx["resolution_role"]
        return ("size", "size") if role == "size" else \
               ("tier", "tier") if role == "tier" else ("", "custom")
    fid = ctx["alias"].get(name, "")
    if fid in ROLE:
        return fid, ROLE[fid]
    return "", "custom"


def _field_of(name: str, decl: dict, ctx: dict) -> dict:
    """一条声明 → 一个面板字段；素材/提示词返回空（它们不在参数区）。

    **只带「摆哪些、叫什么、排哪、归哪段」**：档位、默认值、上下界仍留在 `params`
    里（那是唯一一份）。面板再抄一遍会让 `/api/gen/models` 从 287KB 涨到 508KB，
    而两个前端渲染控件时本来就拿着 `params`——没有理由存两份。
    """
    stype = str(decl.get("type") or "").lower()
    if stype in MEDIA_TYPES:
        return None
    fid, role = _classify(ctx["kind"], name, decl, ctx)
    # 中文名优先用标准面：`ratio` 这类裸键名（第三方照抄上游字段）也要摆成「画面比例」，
    # 否则「统一」只统一了一半——名字还是各家自己的。
    facet = ctx["facets"].get(fid) or ctx["all"].get(fid) or {}
    standard = bool(fid) and fid in ctx["allow"]
    row: dict[str, Any] = {
        "name": name,                       # 提交时的键，一字不改
        "role": role if standard else "custom",
        "group": "standard" if standard else "custom",
        "label": (_facet_label(facet, fid) or str(decl.get("label") or "").strip()
                  or name)[:60],
    }
    if fid and not standard:
        # 有标准名、场景用不到（音频型号里的「画面比例」是视频模板抄来的）：
        # 留在自定义段让它还能调，但要说清为什么它不在通用参数里。
        row["note"] = "当前场景用不到，上游可能忽略"
    unit = decl.get("unit") or (facet.get("unit") if standard else "")
    if unit:
        row["unit"] = str(unit)[:10]
    return row


def _order_key(field: dict) -> tuple[int, str]:
    """面板顺序：按上面的 `ORDER`（= 标准面的字段顺序），不按包作者的书写顺序。"""
    role = str(field.get("role") or "")
    for index, fid in enumerate(ORDER):
        if ROLE.get(fid) == role:
            return index, ""
    return len(ORDER), str(field.get("name") or "")


def _pills(kind: str, std: list[dict]) -> dict:
    """参数条该摆哪几颗胶囊 —— 判定收进服务端，前端不再各猜一遍。

    `vsize` 是「一个值装两件事」的尺寸卡（比例 + 清晰度同一张卡里给）；`aspect` /
    `size` 是分开的两颗；`count` 只有图片节点有（画布循环出图，视频没有）。
    """
    roles = {field["role"] for field in std}
    if "size" in roles:
        return {"aspect": True, "size": True, "duration": False,
                "count": kind == "image", "vsize": True}
    if kind in ("audio", "text"):
        return {"aspect": False, "size": False, "duration": False,
                "count": False, "vsize": False}
    return {"aspect": "ratio" in roles, "size": "tier" in roles,
            "duration": "duration" in roles and kind == "video",
            "count": kind == "image", "vsize": False}


def _owned(kind: str, std: list[dict], pills: dict) -> list[str]:
    """已被胶囊/尺寸卡接管的字段名：参数区不再重复摆同一个旋钮。

    一份值两个控件是本项目的老坑（改错那个静默不生效），所以「谁摆」必须只有一处。
    """
    out = {"prompt"}
    for field in std:
        role = field["role"]
        if pills["vsize"] and role in ("ratio", "tier", "size"):
            out.add(field["name"])
        elif role == "ratio" and pills["aspect"]:
            out.add(field["name"])
        elif role == "tier" and pills["size"]:
            out.add(field["name"])
        elif role == "duration" and pills["duration"]:
            out.add(field["name"])
        elif role == "count" and pills["count"]:
            out.add(field["name"])
    if pills["vsize"]:
        out.add("quality")                  # 画质跟着尺寸卡一起给（与旧口径一致）
    return sorted(out)


# ---------------------------------------------------------------- 对外

def _all_facets() -> dict[str, dict]:
    """所有产物的标准字段（id → facet）：中文名不因「这条型号算哪类」而变。"""
    out: dict[str, dict] = {}
    for kind in ("image", "video", "audio"):
        for facet in gen_standard.facets(kind):
            out.setdefault(str(facet.get("id")), facet)
    return out


def build(row: dict, op: str = "", extra_skip: Any = None) -> dict:
    """目录行 → 参数面板。`op` 给定时只摆这个场景的标准字段（画布按节点状态选）。"""
    kind = kind_of(row)
    scenes = scenes_of(row)
    active = next((item for item in scenes if item["op"] == op), None) \
        if op else (scenes[0] if scenes else None)
    facets = {} if kind == "text" else {str(facet.get("id")): facet
                                        for facet in gen_standard.facets(kind)}
    ctx = {
        "kind": kind,
        "alias": _aliases(),
        "facets": facets,
        "all": _all_facets(),
        "allow": _scene_facets(kind, scenes, op),
        "resolution_role": _resolution_role(_decls(row).get("resolution") or {}),
    }
    skip = _skip_names(row, extra_skip)
    fields = []
    for name, decl in _decls(row).items():
        if name in skip:
            continue
        field = _field_of(name, decl, ctx)
        if field:
            fields.append(field)
    std = sorted((f for f in fields if f["group"] == "standard"), key=_order_key)
    custom = [f for f in fields if f["group"] == "custom"]
    ordered = std + custom
    pills = _pills(kind, std)
    names: dict[str, str] = {}
    for field in std:
        names.setdefault(field["role"], field["name"])
    return {
        "schema": SCHEMA,
        "kind": kind,
        "scene": {"op": str((active or {}).get("op") or ""),
                  "label": str((active or {}).get("label") or "")},
        "groups": [{"id": item["id"], "label": item["label"],
                    "names": [f["name"] for f in ordered if f["group"] == item["id"]]}
                   for item in GROUPS
                   if any(f["group"] == item["id"] for f in ordered)],
        "fields": ordered,
        "names": names,
        "pills": pills,
        "owned": _owned(kind, std, pills),
        "count": len(ordered),
    }


def count_of(panel: Any) -> int:
    """「可调 N 项」的那个 N：与面板摆出来的控件数同源，别再各数一份。"""
    if not isinstance(panel, dict):
        return 0
    count = panel.get("count")
    return int(count) if isinstance(count, int) else 0
