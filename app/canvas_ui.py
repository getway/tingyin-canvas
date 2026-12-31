# -*- coding: utf-8 -*-
"""画布面板的形态数据：画幅、清晰度档、尺寸档、节点分类、布局预设、默认工具。

为什么要单独一份：
  这些值以前散在 `h3-canvas.js` 的 `ASPECTS` / `MP_OPTIONS` / `IMG_OPTIONS` /
  `NODE_CATEGORIES` / `LAYOUT_PRESETS` 里，改一档清晰度或加一个分类都得动前端，
  而前端是从基线仓库同步过来的 —— 一改就冲突。收进 `workflows/_spec/canvas_ui.json`
  之后，改档位是改数据；前端启动时拉一次，拉不到就报错，不悄悄用旧副本。

两件事**不**放在这里：
  - 画幅的取值与文案：那是 H3 契约里 `aspect_ratio` 的枚举，从目录的
    `params.aspect_ratio.options` 读，避免「面板有 2:3、模板不认 2:3」这种错位。
  - 参考槽上限：那是视频工具的能力（`capabilities.ref_slots`），跟着工具走。
"""
from __future__ import annotations

import json
import re
import threading
from pathlib import Path
from typing import Any

from . import config, diag

_LOCK = threading.Lock()
_CACHE: dict[str, Any] = {"mtime": None, "data": {}}
RATIO_RE = re.compile(r"^\s*(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)")


def _path() -> Path:
    return Path(config.ROOT) / "workflows" / "_spec" / "canvas_ui.json"


def raw() -> dict:
    """读 spec 文件（按 mtime 缓存，改完不用重启）。"""
    path = _path()
    try:
        mtime = path.stat().st_mtime
    except OSError:
        return {}
    with _LOCK:
        if _CACHE["mtime"] == mtime:
            return _CACHE["data"]
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, json.JSONDecodeError) as exc:
        diag.note("canvas_ui.read", exc, str(path))
        return {}
    with _LOCK:
        _CACHE["mtime"], _CACHE["data"] = mtime, data if isinstance(data, dict) else {}
    return _CACHE["data"]


def _icon(label: str, long_side: int = 28) -> list[int]:
    """按比例算出小图标的长宽（面板里画的是比例，不是像素）。

    按 32 px 网格取整（与分辨率档同一套网格）：28 网格会把 4:3（28×21）和
    3:4（21×28）的差抹成「横得不够横、竖得不够竖」，32 网格下是 28×21 / 21×28 再
    换成 18 方框内的 18×13.5 / 13.5×18，一眼分得出横竖。
    """
    hit = RATIO_RE.match(str(label or ""))
    if not hit:
        return [long_side, long_side]
    rw, rh = float(hit.group(1)), float(hit.group(2))
    if not rw or not rh:
        return [long_side, long_side]
    # 32 网格：长边 32，短边按真实比例四舍五入（4:3 → 32×24、3:4 → 24×32、9:16 → 18×32，
    # 96×32/54=56.9→57 这类不取整成 56：四舍五入才是真比例，前端再内接到 18 方框）
    grid = 32.0
    if rw >= rh:
        return [int(grid), max(6, int(round(grid * rh / rw)))]
    return [max(6, int(round(grid * rw / rh))), int(grid)]


def _short_label(label: str) -> str:
    return str(label or "").split("(")[0].strip()


def _aspect_options(row: dict) -> list:
    """一个工具声明的画幅选项：参数层优先，再看导入契约反推出来的 app.inputs。"""
    options = (((row.get("params") or {}).get("aspect_ratio") or {}).get("options") or [])
    if options:
        return list(options)
    for item in ((row.get("app") or {}).get("inputs") or []):
        if item.get("key") == "aspect_ratio" and item.get("options"):
            return list(item["options"])
    return []


def _aspect_text(item) -> tuple[str, str]:
    """一个画幅选项拆成 (取值, 文案)。目录里的声明两种形态都有：
    纯字符串 `"16:9"`，或 `{"value": "16:9", "label": "16:9 横屏"}`。
    以前这里一律 `str(item)`，对象就变成 `"{'value': '16:9', 'label': '16:9 横屏'}"`
    这串 Python repr 混进画布的比例网格（2026-12-10 用户截图：「怎么有 json」）。
    """
    if isinstance(item, dict):
        value = str(item.get("value") or item.get("label") or "").strip()
        label = str(item.get("label") or value).strip()
        return value, label or value
    text = str(item if item is not None else "").strip()
    return text, text


def aspects(rows: list[dict], fallback: list[str]) -> list[dict]:
    """画幅清单：取值来自目录里各工具声明的枚举，并集去重；没有声明的工具一律不贡献。

    一条内置模板都没有时（只跑上传的工作流），目录里可能没有任何工具声明
    `aspect_ratio`（上传的模板多用 width/height）。这时用 `canvas_ui.json` 的
    `image.aspect_order` 兜底 —— 它本来就是「画布支持哪几种画幅」的声明。
    """
    out: list[dict] = []
    seen: set[str] = set()
    by_value: dict[str, dict] = {}
    for row in rows:
        for item in _aspect_options(row):
            value_text, label_text = _aspect_text(item)
            value = _short_label(value_text)
            # 「自动」不是一个比例，是「不改网页设置」。它只属于声明式模型的参数面板
            # （浏览器渠道这类），不能进画布的比例网格 —— H3 / 本地模板没有这个档，
            # 摆出来一点就静默退回 16:9（2026-12-01 实测）。
            if value == "自动":
                continue
            if not value:
                continue
            if value in seen:
                # 同一比例可能一处声明短名、一处声明契约枚举全文（带括号）：
                # 面板提交要的是全文，所以后到的更完整就覆盖文案，顺序无关。
                hit = by_value.get(value)
                if hit and "(" in label_text and "(" not in hit["label"]:
                    hit["label"] = label_text
                    hit["icon"] = _icon(value_text)
                continue
            seen.add(value)
            row_out = {"value": value, "label": label_text, "icon": _icon(value_text)}
            by_value[value] = row_out
            out.append(row_out)
    if not out:
        for value in fallback:
            if value and value not in seen:
                seen.add(value)
                out.append({"value": value, "label": value, "icon": _icon(value)})
    return out


def _ref_slots(rows: list[dict]) -> dict:
    """参考槽上限：工具声明了 `ref_slots` 就用它，否则按导入契约的 inputs.max 推。
    多个工具取最大值 —— 面板给的是「最多能挂几个」，具体这个工具吃几个由
    `/resources/tools` 按工具再收一次。"""
    out = {"images": 0, "videos": 0, "audios": 0}
    for row in rows:
        slots = ((row.get("capabilities") or {}).get("ref_slots") or {})
        for key, name in (("images", "image"), ("videos", "video"), ("audios", "audio")):
            out[key] = max(out[key], int(slots.get(name) or 0))
        for key, name in (("images", "images"), ("videos", "videos"), ("audios", "audios")):
            out[key] = max(out[key], int(((row.get("inputs") or {}).get(name) or {}).get("max") or 0))
    return out


def _tool_brief(row: dict) -> dict:
    if not row:
        return {}
    return {
        "id": str(row.get("id") or ""),
        "key": str(next(iter(row.get("aliases") or []), "") or str(row.get("id") or "")),
        "label": str(row.get("label") or ""),
        "short": str(row.get("short") or ""),
        "workflow": str(row.get("workflow") or ""),
    }


def spec() -> dict:
    """前端启动拉一次就够：所有面板档位 + 默认工具 + 参考槽上限。

    默认工具也从目录里取「第一个可用的」：不再有内置条目兜底，目录空就是空，
    前端按空值渲染「先去模型接入上传一份」，绝不假装有个模板能用。
    """
    data = raw()
    from . import gen_catalog
    video_rows = [row for row in gen_catalog.models(on_canvas=True)
                  if row.get("kind") in ("video-h3", "video-generic")]
    image_rows = gen_catalog.models(kind="image", on_canvas=True)
    audio = gen_catalog.default_model("audio") or {}
    video = (gen_catalog.default_model("video-h3")
             or gen_catalog.default_model("video-generic") or {})
    image = gen_catalog.default_model("image") or {}
    # 图片编辑（i2i 槽位）单独一份默认：新建编辑节点按它建，换过模型后跟着变
    edit = _slot_default("i2i")
    anchor = anchor_tool()
    anchor_slot = _anchor_slot(anchor)
    video_ui = data.get("video") if isinstance(data.get("video"), dict) else {}
    image_ui = data.get("image") if isinstance(data.get("image"), dict) else {}
    ratio_list = aspects(video_rows + image_rows,
                         [str(x) for x in (image_ui.get("aspect_order") or [])])
    known = [item["value"] for item in ratio_list]
    order = [str(x) for x in (image_ui.get("aspect_order") or []) if str(x) in known]
    # 声明了但没排进顺序的画幅仍然要能选：追加在后面，别因为漏写一个就消失
    order += [value for value in known if value not in order]
    by_value = {item["value"]: item for item in ratio_list}
    slots = _ref_slots(video_rows)
    seed_spec = ((video.get("params") or {}).get("seed") or {})
    audio_seed = ((audio.get("params") or {}).get("seed") or {})
    return {
        "version": int(data.get("version") or 1),
        "fps": int(data.get("fps") or 24),
        "aspects": [by_value[value] for value in order],
        "image_aspects": order,
        "megapixels": list(video_ui.get("megapixels") or []),
        # 标准档 ↔ MP 映射只写在 canvas_ui.json；画布 dock 与 H3 面板共用。
        "video_standard_tiers": list(video_ui.get("standard_tiers") or []),
        "duration": dict(video_ui.get("duration") or {}),
        "image_long_edges": list(image_ui.get("long_edges") or []),
        "image_counts": list(image_ui.get("counts") or []),
        "refs": {"images": int(slots.get("images") or 0),
                 "videos": int(slots.get("videos") or 0),
                 "audios": int(slots.get("audios") or 0)},
        "seed_max": {"video": int(seed_spec.get("max") or 4294967295),
                     "audio": int(audio_seed.get("max") or 2147483647)},
        "node_categories": list(data.get("node_categories") or []),
        "layout_presets": list(data.get("layout_presets") or []),
        # 区域排版的分类与默认格位（canvas-layout-tidy.js 读这份，不在前端写死清单）
        "layout_zones": list(data.get("layout_zones") or []),
        "defaults": {"video": _tool_brief(video), "audio": _tool_brief(audio),
                     "image": _tool_brief(image or {}), "edit": _tool_brief(edit),
                     # 接续模板：工作流 + 源视频落点，补丁层（h3-anchor-source）读这两个
                     "anchor": {"workflow": str(anchor.get("workflow") or ""),
                                "label": str(anchor.get("short") or anchor.get("label") or ""),
                                "slot": str(anchor_slot or "")}},
    }


def _slot_default(slot: str) -> dict:
    """能力槽位默认条目（如 i2i = 图片编辑）；没有就回空。"""
    from . import gen_catalog, workflow_registry
    try:
        mid = workflow_registry.default_for_kind(slot)
    except Exception:  # noqa: BLE001 - 注册表读不到不该让画布规格 500
        return {}
    return (gen_catalog.model(mid) or {}) if mid else {}


def anchor_tool() -> dict:
    """接续模板（capabilities.anchor=True 的那条）。"""
    from . import gen_catalog
    for row in gen_catalog.models(kind="video-h3"):
        if (row.get("capabilities") or {}).get("anchor"):
            return row
    return {}


def _anchor_slot(row: dict) -> str:
    """接续源视频的落点（`900.file`）。

    以前直接读 `refs.context.slot`：内置清单写的是 `context`，导入反推写的是变量名
    `context_video`，换一种写法补丁层就整块失效（还要人肉去查为什么「接续」按钮
    点了没反应）。这里按「落点 → 契约变量」回查，键名叫什么都不影响。
    """
    from . import workflow_spec
    refs = ((row.get("request") or {}).get("refs") or {})
    if not refs:
        return ""
    try:
        entries = workflow_spec.load(str(row.get("workflow") or "")).get("entries") or {}
    except Exception:  # noqa: BLE001 - 模板/契约读不到就当作没有接续槽
        return ""
    return workflow_spec.dedicated_slot(refs, entries)
