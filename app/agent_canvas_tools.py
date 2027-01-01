# -*- coding: utf-8 -*-
# hardcode-audit: data-layer —— 参数类型表与工具清单是数据，不是端点/模型表。
"""画布工具 → OpenAI function 形状（原生 function calling 的「浏览器执行」那一半）。

**为什么要有这层**（2026-11-23 现场）：上游支持 `tools` 参数时，模型只拿到
`agent_server_tools` 那 6 个服务端工具（任务中心 / 模型目录 / 生成提交），
画布工具（`node.get` / `prompt.set` / `flow.batch` …）却只存在于**正文协议**里
（```agent-tool 围栏）。于是模型照着围栏名去编一个叫 `agent-tool` 的函数，
服务端白名单里没有它 → 每个动作都被拒成「工具未开放给这个助手」，
界面上就是「读也被拒、生成也被拒」，画布一次都动不了。

这里把 `agent_protocol.TOOL_ARGS` / `TOOL_USAGE` / `agent_store.TOOL_GROUPS`
这**同一份**工具定义转成 JSON Schema，不另抄一张表：加工具只改 `TOOL_ARGS`，
参数结构在下面 `_PARAM_DESC` / `_overrides` 里补。执行权仍在浏览器
（`__cagent.runTool`）——provider 只把这类调用转成 step 事件，前端执行完带
`tool_results` 回来续跑，与正文协议同一条路。

**`ui.ask` 也下发**（2026-12-18）：它不是动作，但原生模式下不下发，模型就
无从出确认卡（协议又明令不许输出围栏）。provider 收到 ui_ask 调用时转成
ask 事件画确认卡，不进前端执行器——`agent_store.NON_EXECUTABLE_TOOLS`
仍表示「前端 runTool 没有它的执行分支」，与「是否下发」是两件事。

工具名在这里保持点号协议名；下发给上游时由 provider 换成下划线版
（严格网关不收点号），回包再映射回点号。
"""
from __future__ import annotations

import copy
from typing import Any

from . import agent_protocol as proto
from . import agent_store

# 权限位 → 工具分组。分组表在 agent_store.TOOL_GROUPS（read/write/delete）。
_GROUP_CAP = {"read": "read", "write": "write", "delete": "delete"}

_STR = {"type": "string"}
_NUM = {"type": "number"}
_INT = {"type": "integer"}
_BOOL = {"type": "boolean"}
_STR_LIST = {"type": "array", "items": {"type": "string"}}
# wait 的真实口径（canvas-agent.js waitSeconds）：true=默认等 600s，
# false/0=不等，数字=等多少秒（夹到 1800）。
_WAIT = {"type": ["boolean", "number"],
         "description": "是否等产物：true=等到出片（默认 600 秒），数字=最多等多少秒（上限 1800），false/0=提交后立即返回"}

# 参数说明：每个参数一句。结构复杂的在 _overrides 里给 items/properties/枚举，
# 这里只兜底类型与说明——参数无 description 时模型只能猜，猜错就是一轮废动作。
_PARAM_DESC: dict[str, tuple[dict[str, Any], str]] = {
    "query": (_STR, "检索关键字（匹配节点 id / 名称 / 提示词，或资产名）"),
    "type": (_STR, "节点类型过滤，取画布里实际出现的 type 值"),
    "limit": (_INT, "最多返回多少条"),
    "node_id": (_STR, "目标节点 id（省略时作用于当前选中节点）"),
    "node_ids": (_STR_LIST, "目标节点 id 列表"),
    "kind": (_STR, "资产类型过滤（如 image / video），省略为全部"),
    "text": (_STR, "文本内容（提示词全文 / 要机检的提示稿）"),
    "name": (_STR, "名称"),
    "x": (_NUM, "画布横坐标（世界坐标）"),
    "y": (_NUM, "画布纵坐标（世界坐标）"),
    "dx": (_NUM, "横向偏移量（相对移动 / 复制偏移）"),
    "dy": (_NUM, "纵向偏移量（相对移动 / 复制偏移）"),
    "count": (_INT, "复制份数（1–8）"),
    "from": (_STR, "上游节点 id（它的产物成为下游的输入）"),
    "to": (_STR, "下游节点 id"),
    "wait": (_WAIT, ""),
    "connect_from": (_STR, "新建后从这个已有节点连一条线进来"),
    "materials": (_STR_LIST, "素材地址列表（asset 节点取第一条放上画布；image 节点作参考图，最多 5 张）"),
    "tags": (_STR_LIST, "存入资产库时带的标签"),
    "op": (_STR, "图片操作"),
    "rect": ({"type": "object"}, "裁剪矩形（原图像素坐标）"),
    "at": (_STR, "截帧位置"),
    "seconds": (_NUM, "截帧时间点（秒，at=time 时必填）"),
    "multiplier": (_NUM, "插帧倍率"),
    "scale": (_NUM, "放大倍率"),
    "duration": (_NUM, "目标时长（秒）"),
    "aspect": (_STR, "画幅，如 16:9 / 9:16 / 1:1"),
    "title": (_STR, "标题（画布标题或确认卡标题）"),
    "project": (_STR, "可选，画布归属项目名"),
    "note": (_STR, "确认卡说明文字"),
    "submit": (_STR, "确认按钮文案"),
    "pipeline_id": (_STR, "流水线 id"),
    "canvas_id": (_STR, "画布 id"),
    "source": (_STR, "流水线输入来源（按流水线配置填写）"),
    "only_step": (_STR, "只跑这一步（步骤 id）；与 stop_after 二选一"),
    "stop_after": (_STR, "跑到这一步为止（步骤 id）；与 only_step 二选一"),
    "run_id": (_STR, "流水线执行 id（省略时列最近的执行）"),
    "step_id": (_STR, "停在确认点的步骤 id"),
    "action": (_STR, "表态：approve 放行 / keep 沿用旧产物 / rerun 重跑这一步"),
    "edits": ({"type": "object"}, "确认时顺带改的内容，可带 {params:{...}} 或 {artifacts:{...}}"),
    "pack": (_STR, "技能包 id"),
    "path": (_STR, "技能包内相对路径"),
    "cursor": (_STR, "分页游标（上一页返回的 next_cursor）"),
}

# node.create 单节点参数（nodes 数组每项同构）。枚举以执行端为准：
# canvas-agent.js 只认 prompt/image/video/audio/asset，其余落 prompt。
_CREATE_PROPS: dict[str, Any] = {
    "node_type": {"type": "string",
                  "enum": ["prompt", "image", "video", "audio", "asset"],
                  "description": "节点类型：prompt 提示词 / image 图片生成 / video 视频生成 / audio 音色 / asset 已有素材（配 materials）"},
    "type_id": {"type": "string",
                "description": "自定义节点类型 id（与 node_type 二选一，优先于 node_type）"},
    "text": {"type": "string", "description": "写进节点自身的提示词"},
    "name": {"type": "string", "description": "节点名"},
    "x": {"type": "number", "description": "画布横坐标（省略自动落位）"},
    "y": {"type": "number", "description": "画布纵坐标（省略自动落位）"},
    "connect_from": {"type": "string", "description": "新建后从这个已有节点连一条线进来"},
    "materials": {"type": "array", "items": {"type": "string"},
                  "description": "素材地址列表（asset 取第一条；image 作参考图，最多 5 张）"},
}

# node.set_params 的 params 白名单（canvas-agent.js PARAM_KEYS）：
# 白名单外的键执行端直接忽略，全不认才报错——schema 里写死，模型别发明键。
_SET_PARAMS_PROPS: dict[str, Any] = {
    "model": {"type": "string", "description": "模型 id（图片/视频目录里的 id 或短名，目录里没有会被拒）"},
    "aspectRatio": {"type": "string", "description": "画幅，如 16:9 / 9:16 / 1:1"},
    "duration": {"type": "number", "description": "视频时长（秒）"},
    "seed": {"type": "number", "description": "随机种子"},
    "megapixels": {"type": "number", "description": "百万像素档位"},
    "resolution": {"type": "string", "description": "分辨率档位"},
    "imgCount": {"type": "number", "description": "一次生成的图片张数"},
    "imgLong": {"type": "number", "description": "图片长边像素"},
}


_STATIC_OVERRIDES: dict[str, dict[str, Any]] = {
    "media.op": {"op": {"type": "string", "enum": ["rot-l", "rot-r", "flip-h", "flip-v"],
                        "description": "rot-l 左旋90° / rot-r 右旋90° / flip-h 水平翻转 / flip-v 垂直翻转"}},
    "media.crop": {"rect": {"type": "object", "description": "裁剪矩形（原图像素坐标）",
                            "properties": {k: {"type": "number", "description": d} for k, d in
                                           (("x", "左上角横坐标"), ("y", "左上角纵坐标"),
                                            ("w", "宽度"), ("h", "高度"))},
                            "required": ["x", "y", "w", "h"], "additionalProperties": False}},
    "media.frame": {"at": {"type": "string", "enum": ["first", "last", "time"],
                           "description": "first 首帧 / last 尾帧 / time 指定秒数（配 seconds）"}},
    "pipeline.confirm": {
        "action": {"type": "string", "enum": ["approve", "keep", "rerun"],
                   "description": "approve 放行继续 / keep 沿用旧产物 / rerun 重跑这一步"},
        "edits": {"type": "object", "description": "顺带改的内容",
                  "properties": {"params": {"type": "object", "description": "改这一步的参数"},
                                 "artifacts": {"type": "object", "description": "改这一步的产物"}},
                  "additionalProperties": False}},
    "canvas.create": {
        "title": {"type": "string", "description": "新画布标题（如剧本名，省略默认「画布」）"},
        "project": {"type": "string", "description": "可选，归属项目名"}},
}


def _overrides(tool: str) -> dict[str, dict[str, Any]]:
    """关键工具的参数结构（items / properties / 枚举），以执行端真实接受值为准。"""
    if tool in _STATIC_OVERRIDES:
        return copy.deepcopy(_STATIC_OVERRIDES[tool])
    if tool == "flow.batch":
        return {
            "shots": {
                "type": "array", "description": "镜头清单（1–24 个），每项一个镜头",
                "items": {"type": "object",
                          "properties": {
                              "prompt": {"type": "string", "description": "该镜头的提示词（必填）"},
                              "name": {"type": "string", "description": "镜头名（省略自动编号）"},
                              "duration": {"type": "number", "description": "视频时长（秒）"},
                              "aspectRatio": {"type": "string", "description": "画幅，如 16:9 / 9:16"},
                          },
                          "required": ["prompt"], "additionalProperties": False}},
            "stages": {"type": "array",
                       "items": {"type": "string", "enum": ["image", "video"]},
                       "description": "[\"image\",\"video\"]=首帧图→成片两段；省略或 [\"video\"]=只建视频节点"},
            "reference_ids": {"type": "array", "items": {"type": "string"},
                              "description": "要连到每个镜头的已有节点 id（参考图/角色锚点）"},
            "auto_run": {"type": "boolean",
                         "description": "true=建完立即开跑（有首帧先跑首帧，回来自动接着跑成片）并等产物"},
            "x": {"type": "number", "description": "整批落点的横坐标（省略自动选位）"},
            "y": {"type": "number", "description": "整批落点的纵坐标（省略自动选位）"},
        }
    if tool == "node.set_params":
        return {"params": {"type": "object", "properties": copy.deepcopy(_SET_PARAMS_PROPS),
                           "additionalProperties": False,
                           "description": "要改的生成参数，只认 properties 里列出的键"}}
    if tool == "node.create":
        out = copy.deepcopy(_CREATE_PROPS)
        out["nodes"] = {"type": "array",
                        "description": "一次建多个节点：每项与单节点参数同构；给了 nodes 就忽略顶层单节点参数",
                        "items": {"type": "object", "properties": copy.deepcopy(_CREATE_PROPS),
                                  "additionalProperties": False}}
        return out
    if tool == "node.move":
        return {"nodes": {"type": "array", "description": "批量移动：每项 {id, x, y} 或 {id, dx, dy}",
                          "items": {"type": "object",
                                    "properties": {
                                        "id": {"type": "string", "description": "节点 id"},
                                        "x": {"type": "number", "description": "目标横坐标"},
                                        "y": {"type": "number", "description": "目标纵坐标"},
                                        "dx": {"type": "number", "description": "横向偏移"},
                                        "dy": {"type": "number", "description": "纵向偏移"}},
                                    "required": ["id"], "additionalProperties": False}}}
    if tool == "ui.ask":
        return {"groups": {
            "type": "array", "description": "确认项分组（最多 4 组，每组最多 12 个选项）",
            "items": {"type": "object",
                      "properties": {
                          "key": {"type": "string", "description": "组标识（回传选择时用）"},
                          "label": {"type": "string", "description": "组标题"},
                          "multi": {"type": "boolean", "description": "true=可多选（缺省），false=单选"},
                          "options": {"type": "array", "description": "选项列表",
                                      "items": {"type": "object",
                                                "properties": {
                                                    "value": {"type": "string", "description": "选项值（回传给你的就是它）"},
                                                    "label": {"type": "string", "description": "选项显示名"},
                                                    "desc": {"type": "string", "description": "选项补充说明"},
                                                    "checked": {"type": "boolean", "description": "是否默认勾选"}},
                                                "required": ["value", "label"],
                                                "additionalProperties": False}}},
                      "required": ["label", "options"], "additionalProperties": False}}}
    if tool in ("media.interpolate", "media.upscale"):
        key = "multiplier" if tool.endswith("interpolate") else "scale"
        return {key: {"type": "number", "enum": [2, 3], "description": "倍率，只认 2 或 3"}}
    return {}


def _tokens(spec: str) -> list[tuple[str, bool]]:
    """`node_id? | node_ids!, params!` → `[(node_id, False), (node_ids, False), (params, True)]`。

    逗号分参数，同一段里 `|` 分「二选一」。二选一组里的 `!` 不当必填：标上去就
    变成「必须同时给 node_id 和 node_ids」，是永远满足不了的 schema。
    """
    out: list[tuple[str, bool]] = []
    for chunk in str(spec or "").split(","):
        names = [part.strip().rstrip("!?").strip() for part in chunk.split("|")]
        group = len([name for name in names if name]) > 1
        for part in chunk.split("|"):
            name = part.strip().rstrip("!?").strip()
            if not name or any(name == seen for seen, _ in out):
                continue
            out.append((name, part.strip().endswith("!") and not group))
    return out


def schema_of(name: str) -> dict[str, Any]:
    """一个工具的参数 JSON Schema：每个参数都有 type + description，
    数组有 items、对象有 properties、有限取值有 enum。"""
    spec = str(proto.TOOL_ARGS.get(name) or "")
    over = _overrides(name)
    props: dict[str, Any] = {}
    required: list[str] = []
    for param, needed in _tokens(spec):
        if param in over:
            props[param] = copy.deepcopy(over[param])
        else:
            base, desc = _PARAM_DESC.get(param, (_STR, param))
            prop = copy.deepcopy(base)
            if desc and "description" not in prop:
                prop["description"] = desc
            props[param] = prop
        if needed:
            required.append(param)
    out: dict[str, Any] = {"type": "object", "properties": props}
    if required:
        out["required"] = required
    return out


def _description(name: str) -> str:
    usage = str(proto.TOOL_USAGE.get(name) or "").strip()
    spec = str(proto.TOOL_ARGS.get(name) or "").strip()
    if not spec:
        return usage
    # 「省略 node_id 就作用于当前选中节点」这句只对真带 node_id 的工具成立，
    # 挂在 node.connect / flow.batch 上会把模型带偏。
    tail = "（? 可省" + ("；省略 node_id 时作用于当前选中节点" if "node_id" in spec else "") + "）"
    return f"{usage}。参数：{spec}{tail}"


def allowed_groups(agent: dict[str, Any]) -> set[str]:
    """这个助手的权限位能开哪几组工具（默认 read/write 开、delete 关）。"""
    caps = agent.get("capabilities") if isinstance(agent.get("capabilities"), dict) else {}
    groups = {"read"} if caps.get("read", True) else set()
    if caps.get("write", True):
        groups.add("write")
    if caps.get("delete", False):
        groups.add("delete")
    return groups


def available(agent: dict[str, Any]) -> list[dict[str, Any]]:
    """本次会话要下发给模型的画布工具（OpenAI function 形状，点号协议名）。"""
    groups = allowed_groups(agent)
    rows: list[dict[str, Any]] = []
    for name in sorted(proto.TOOL_ARGS):
        if name not in proto.CANVAS_TOOLS and name != proto.ASK_TOOL:
            continue                      # 没有执行/渲染分支的名字不下发
        if _GROUP_CAP.get(str(agent_store.TOOL_GROUPS.get(name) or "")) not in groups:
            continue
        rows.append({"type": "function", "function": {
            "name": name,
            "description": _description(name),
            "parameters": schema_of(name),
        }})
    return rows


def names(agent: dict[str, Any]) -> list[str]:
    """本次实际下发的画布工具名（执行时校验用）。"""
    return [row["function"]["name"] for row in available(agent)]
