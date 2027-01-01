# -*- coding: utf-8 -*-
"""槽位的两样「语义派生」：菜单分组 与 档位取值（AGENTS §18.4）。

为什么单独一份：`app/tool_links.py` 是解析内核，加了渠道与自定义槽位之后已经贴着
R11 的 400 行上限；这两段是纯函数（只读槽位行 + 应用参数声明，不碰文件、不碰锁），
放这里两边都不超，也方便单独验算。

档位有两种形态，区别只在「值怎么递给应用」：

  - 长边档（``long_side``）：值是像素整数（2048 / 4096 / 6144）。
  - 倍数档（``factor``）：值**原样**递给应用，多半是 ``2`` / ``4`` 这种字符串枚举
    （也有应用写 ``x2``，那就以应用声明为准）。这里绝不做 int() 转换 —— 转了就把
    枚举变成数字，节点直接报错。

档位值从哪来（2026-12-13 定）：清单只写「哪个参数」，值**问应用声明**。
以前清单里抄了一份 ``values: ["x2","x4"]``，与应用契约的 ``['1','2','4']`` 差一个
前缀就整单 bad_enum —— 同一个数字有两份写法，迟早对不上。
"""
from __future__ import annotations


def default_group(slot_row: dict) -> str:
    """清单里没写 group 的老条目按 id 推一个，别让入口掉进「我的工具」里找不着。"""
    slot_id = str(slot_row.get("id") or "")
    if slot_id.startswith("video."):
        return "video.tools"
    if "upscale" in slot_id:
        return "image.upscale"
    if slot_id in ("image.inpaint", "image.remove", "image.outpaint"):
        return "image.mask"
    return "image.tools"


def declared_options(params: dict, param: str) -> tuple[list, dict]:
    """应用声明里这个参数的选项（值 + 中文名）。不是选项型参数就没有档位可问。

    目录里 ``type: select`` 的 options 可能是裸字符串，也可能是 ``{value,label}``
    （``builtin_apps.json`` 两种都出现过），这里统一成「值列表 + 值→名」。
    不问应用要一份、自己再抄一份，是档位与契约走散的唯一原因。
    """
    spec = params.get(param) if isinstance(params, dict) else None
    if not isinstance(spec, dict):
        return [], {}
    if str(spec.get("type") or "") not in ("select", "enum"):
        return [], {}
    values: list = []
    labels: dict = {}
    for item in spec.get("options") or []:
        value = item.get("value") if isinstance(item, dict) else item
        if value is None or str(value) == "":
            continue
        values.append(str(value))
        if isinstance(item, dict) and item.get("label"):
            labels[str(value)] = str(item["label"])
    return values, labels


def _declarations(raw) -> list[dict]:
    """`tiers` 可以是一份声明，也可以是一串候选（见 tiers_of 的说明）。"""
    if isinstance(raw, dict):
        return [raw]
    if isinstance(raw, list):
        return [d for d in raw if isinstance(d, dict)]
    return []


def _one(decl: dict, params: dict) -> tuple[str, str, list, dict]:
    param = str(decl.get("param") or "")
    kind = "factor" if str(decl.get("kind") or "") == "factor" else "long_side"
    if not param or param not in params:
        return kind, "", [], {}
    if kind == "factor":
        values = [str(v) for v in (decl.get("values") or []) if str(v)]
        declared, labels = declared_options(params, param)
        if not values:
            return kind, param, declared, labels
        # 清单写了值：只补中文名，不替换值（值以清单为准，老配置照原样送）
        return kind, param, values, {v: labels[v] for v in values if v in labels}
    sides = [int(x) for x in (decl.get("sides") or []) if str(x).isdigit()]
    return kind, param, sides, {}


def tiers_of(slot_row: dict, params: dict) -> tuple[str, str, list, dict]:
    """(档位形态, 落点参数, 档位值, 值→中文名)。应用没声明这个参数就一律不给。

    「没声明就不给」是硬规矩：执行器对未知参数是 400，不是忽略。
    清单显式写了 values/sides 就用它（老清单、用户自定义槽位），一分钱不改；
    没写就按应用声明现取 —— 换应用档位跟着变，也不用回来补清单。

    一个入口能被换成「表达同一个意思、参数名不同」的几个应用，所以 `tiers` 也接受
    **一串候选**，取第一条「应用真声明了这个参数」的（``[{...`` 倍数}``, {...`` 长边}``]``，
    见 ``workflows/_spec/tool_links.json`` 的 ``image.upscale``）。写一条也照旧。
    档位语义跟着**绑着的应用**走，不是跟着清单走：把入口从倍数应用换成长边应用，
    菜单里的档位当场变成 2K/4K/6K，不需要改代码、也不会留下对不上的参数名。
    """
    decls = _declarations(slot_row.get("tiers"))
    for decl in decls:
        kind, param, values, labels = _one(decl, params)
        if param:
            return kind, param, values, labels
    return (_one(decls[0], params)[0] if decls else "long_side"), "", [], {}


def _tier_range(params: dict, param: str) -> dict | None:
    """连续数值型档位参数（如 c_long_side 1024-8192 step 64）的范围声明，供前端开放自定义输入。"""
    if not param or not isinstance(params, dict):
        return None
    spec = params.get(param)
    if not isinstance(spec, dict) or spec.get("type") != "number":
        return None
    lo, hi = spec.get("min"), spec.get("max")
    if lo is None or hi is None:
        return None
    return {
        "min": float(lo),
        "max": float(hi),
        "step": float(spec.get("step") or 1),
        "default": float(spec.get("default") if spec.get("default") is not None else lo),
    }


def _extra_knobs(params: dict, tier_param: str) -> list[dict]:
    """除主档位/提示词/随机种子外的可调数值旋钮（如 Kandinsky 的创意强度 c_creativity）。"""
    if not isinstance(params, dict):
        return []
    skip = {"prompt", "negative_prompt", "seed", "batch_size", str(tier_param or "")}
    knobs: list[dict] = []
    for key, spec in params.items():
        if key in skip or not isinstance(spec, dict):
            continue
        if spec.get("type") != "number":
            continue
        lo, hi = spec.get("min"), spec.get("max")
        if lo is None or hi is None:
            continue
        knobs.append({
            "key": key,
            "label": str(spec.get("label") or key),
            "min": float(lo),
            "max": float(hi),
            "step": float(spec.get("step") or 1),
            "default": float(spec.get("default") if spec.get("default") is not None else lo),
        })
    return knobs[:4]


def _candidate(row: dict, slot_row: dict, bound_id: str, links: dict) -> dict:
    """一个应用在这条入口下的「可跑配方」：素材槽、档位、范围与额外旋钮、一句说明。

    `links` 是 tool_links 注入的三个判据（accepts / ref_slot / app_row）：
    这里反向 import 会把两个模块连成逻辑环（import_lint）。
    """
    accept = "video" if slot_row.get("accept") == "video" else "image"
    params = row.get("params") if isinstance(row.get("params"), dict) else {}
    kind, param, values, labels = tiers_of(slot_row, params)
    app_id = str(row.get("id") or "")
    trange = _tier_range(params, param)
    return {
        "id": app_id,
        "label": str(row.get("label") or app_id),
        "note": str(row.get("note") or ""),
        "workflow": str(row.get("workflow") or ""),
        # 产物类型：前端靠它决定「这是放大」还是「这是重绘」（节点标题、要不要提示词框）
        "kind": str(row.get("kind") or ""),
        # 这条工作流吃不吃提示词：超分这类纯图像处理不吃，节点上就不该出提示词框
        "needs_prompt": "prompt" in params,
        "ref_slot": links["ref_slot"](row, accept),
        "tiers": values,
        "tiers_kind": kind if values else "",
        "tiers_param": param,
        "tier_labels": labels if values else {},
        "tier_range": trange,
        "knobs": _extra_knobs(params, param),
        "bound": app_id == bound_id,
    }


def candidates(slot_row: dict, bound_id: str, links: dict) -> list[dict]:
    """这条入口**现在能用**的全部工作流：目录里干得了这活、且用户已启用的，加上绑着的那条。

    为什么菜单不能只按槽位列（2026-12-13 用户：「放大还有一个怎么没放进来」）：
    一个分组有几条槽位就只有几条，用户在设置里换绑一次，被换下来的应用就从菜单里
    消失 —— 它在目录里明明还在、也还能跑，只是没有入口指它了。菜单该按**工作流**摊开，
    绑定只决定「哪条排最前、哪条标默认」。
    """
    from . import gen_catalog

    out: list[dict] = []
    seen: set = set()
    try:
        rows = gen_catalog.models()
    except Exception:  # noqa: BLE001 - 目录读不出来不该让右键菜单打不开
        rows = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        ok, _why = links["accepts"](row, slot_row)
        app_id = str(row.get("id") or "")
        if ok and app_id and app_id not in seen:
            seen.add(app_id)
            out.append(_candidate(row, slot_row, bound_id, links))
    # 绑着的那条即使没进「已启用目录」（出厂默认常常就是一个本地工作流）也要在列，
    # 否则菜单里连「默认那条」都看不见。
    if bound_id and bound_id not in seen:
        row = links["app_row"](bound_id)
        if isinstance(row, dict):
            out.insert(0, _candidate(row, slot_row, bound_id, links))
    return out
