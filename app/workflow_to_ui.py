# -*- coding: utf-8 -*-
"""把平台内部的 API 格式工作流，翻成 ComfyUI 前端能打开的「保存格式」。

为什么需要这一层：平台内部一律用 API 格式（`{"136": {"class_type": ..., "inputs": ...}}`），
因为那就是 `POST /prompt` 吃的东西；而 ComfyUI 编辑器吃的是另一种写法
（`{"nodes": [...], "links": [...]}`，带坐标、控件数组、输出槽）。两份 JSON 的字段几乎
不重叠，删字段转不过去 —— 必须按 `object_info` 重新推一遍。

ComfyUI 官方文档确实说 API 格式也能在 UI 里打开，但它同时写了「没有布局，节点会堆在
一起」。实测就是全部叠在 (0,0)：连线按节点号胡乱牵、控件数组缺失，人根本没法改。所以
这里做真正的反推：还原因果顺序、控件数组、输出槽和坐标。

三条容易翻车的规矩（都对着一份真实 UI 导出核过）：

1. `inputs` 数组**只放连线输入**，widget（提示词、steps 这类）不进数组，只在
   `widgets_values` 里按位置出现。
2. `widgets_values` 的顺序 = 节点定义的 required → optional。`seed` / `noise_seed`
   后面会**多占一格**（前端的「生成后控制」下拉），漏掉它 steps/cfg 会整体左移一位。
3. `properties["Node name for S&R"]` 必须等于 `type`，否则前端的搜索替换失效。

产物同时带 `widgets_values`（老前端按位置读）和 `widgets_values_named`（新版前端按名字读），
两边都能对上。
"""
from __future__ import annotations

from typing import Any, Optional

# 控件类型集合与 `workflow_ui` 同源，别各写一份：新版 ComfyUI（0.4x）把 COMBO 从
# 「第一项是选项数组」改成了 `["COMBO", {"options": [...]}]`，两份定义一旦漂移，
# 这里就会把下拉框当成连线孔，导出的 `widgets_values` 直接少一项。
from .workflow_ui import WIDGET_TYPES, _RUNTIME_KEYS

# 前端会在这几个输入后面再塞一个「生成后控制」下拉。它不进 API，但占 widgets_values 一格。
CONTROL_AFTER = frozenset({"seed", "noise_seed", "rand_seed", "random_seed"})

# 自动布局的步长：一列一列往右排，同层竖着摞。数值只求「不重叠、看着不挤」。
COL_STEP = 400
ROW_STEP = 280
NODE_W = 320
NODE_H = 200

# 「图里没有这个键」与「图里明确写了 null」要分开：前者补默认值，后者照原样写 null
_MISSING = object()


class ToUIError(ValueError):
    """翻不成 UI 格式（空图、只有元数据等）。调用方转 400 并把原因说给用户。"""


def _options(spec) -> dict:
    return spec[1] if len(spec) > 1 and isinstance(spec[1], dict) else {}


def _is_widget(spec) -> bool:
    """这条输入在编辑器里是控件还是连线孔。

    `forceInput: true` 的即使类型是 INT 也是连线孔 —— Qwen 系有些节点就这么把
    「步数」做成可接上游计算结果的输入，按控件渲染会多画一个没人用的框。
    """
    if not isinstance(spec, (list, tuple)) or not spec:
        return False
    if _options(spec).get("forceInput"):
        return False
    head = spec[0]
    if isinstance(head, (list, tuple)):
        return True                       # COMBO：选项表
    return isinstance(head, str) and head.upper() in WIDGET_TYPES


def _default_of(spec):
    options = _options(spec)
    if "default" in options:
        return options["default"]
    head = spec[0] if spec else ""
    if isinstance(head, (list, tuple)):
        return head[0] if head else ""
    kind = str(head).upper()
    if kind == "COMBO":
        # 新版写法把选项挪进了 options；拿不到就给空串，编辑器会显示成未选中
        choices = options.get("options") or []
        return choices[0] if choices else ""
    if kind == "INT":
        return 0
    if kind == "FLOAT":
        return 0.0
    if kind == "BOOLEAN":
        return False
    return ""


def _input_specs(node_info: dict) -> list[tuple[str, list, bool]]:
    """按 required → optional 还原定义顺序。`widgets_values` 就是按这个顺序排的。"""
    io = node_info.get("input") or {}
    order = node_info.get("input_order") or {}
    rows: list[tuple[str, list, bool]] = []
    for group in ("required", "optional"):
        bucket = io.get(group) or {}
        names = list(order.get(group) or [])
        for name in bucket:
            if name not in names:
                # `input_order` 有时只列界面上靠前的那些，动态下拉、老牌第三方节点
                # （VHS_VideoCombine 的 pix_fmt / crf）会漏在后面。漏一项就等于少一格
                # `widgets_values`，后面所有控件整体左移。
                names.append(name)
        for name in names:
            spec = bucket.get(name)
            if spec is None:
                continue
            rows.append((str(name), spec, _is_widget(spec)))
    return rows


def _is_link(value) -> bool:
    """API 里的连线写法：`["7", 0]`，偶尔带第三位类型 `["7", 0, "IMAGE"]`。"""
    return (isinstance(value, list) and len(value) >= 2
            and isinstance(value[0], (str, int)) and str(value[0]).lstrip("-").isdigit())


def _layers(node_ids: list[str], edges: list[tuple[str, str]]) -> dict[str, int]:
    """最长路径分层：上游全部排完才轮到下游，同层竖排。"""
    indeg = {n: 0 for n in node_ids}
    down: dict[str, list[str]] = {n: [] for n in node_ids}
    for origin, target in edges:
        if origin in down and target in indeg:
            down[origin].append(target)
            indeg[target] += 1
    layer = {n: 0 for n in node_ids}
    queue = [n for n in node_ids if indeg[n] == 0]
    seen = 0
    while queue:
        node = queue.pop(0)
        seen += 1
        for target in down[node]:
            layer[target] = max(layer[target], layer[node] + 1)
            indeg[target] -= 1
            if indeg[target] == 0:
                queue.append(target)
    if seen != len(node_ids):
        # 有环（少见，通常是 Reroute/分支绕回来的）：剩下的丢到最后一列，别死循环
        tail = max(layer.values() or [0]) + 1
        for node in node_ids:
            if indeg[node] > 0:
                layer[node] = tail
    return layer


def _topo_order(node_ids: list[str], edges: list[tuple[str, str]]) -> dict[str, int]:
    """`order` 字段：前端的执行/绘制顺序，必须唯一。分层结果展开就是拓扑序。"""
    layer = _layers(node_ids, edges)
    ordered = sorted(node_ids, key=lambda n: (layer[n], node_ids.index(n)))
    return {node: index for index, node in enumerate(ordered)}


def to_ui(workflow: dict, info: Optional[dict] = None,
          title: str = "") -> tuple[dict, list[str]]:
    """API 图 → ComfyUI 保存格式。返回 `(ui_json, notes)`。

    `info` 是 `/object_info`（不传就自己去问）；问不到时退化成「按图里出现的连线顺序」
    排输入，能打开但控件可能错位 —— 那种情况会写进 notes 提醒。
    """
    from . import comfy, workflow_probe

    if not isinstance(workflow, dict) or not workflow:
        raise ToUIError("工作流是空的，没有可导出的节点")
    graph = {str(key): body for key, body in
             (workflow_probe.strip_meta(workflow) or {}).items()
             if isinstance(body, dict) and body.get("class_type")}
    if not graph:
        raise ToUIError("这份 JSON 里没有节点图（只有元数据或不是 API 格式）")

    if info is None:
        try:
            info = comfy.object_info()
        except Exception:  # noqa: BLE001 - 问不到就退化，不因为连不上 ComfyUI 导不出去
            info = {}
    info = info if isinstance(info, dict) else {}

    notes: list[str] = []
    missing: set[str] = set()

    node_ids = list(graph)
    wiring: dict[str, list[dict]] = {}
    for node_id in node_ids:
        body = graph[node_id]
        klass = str(body.get("class_type") or "")
        node_info = info.get(klass) or {}
        if not node_info:
            missing.add(klass)
        specs = _input_specs(node_info)
        rank = {name: index for index, (name, _spec, _w) in enumerate(specs)}
        spec_at = {name: spec for name, spec, _w in specs}
        rows: list[dict] = []
        for name, value in (body.get("inputs") or {}).items():
            if not _is_link(value):
                continue
            origin = str(value[0])
            if origin not in graph:
                notes.append(f"节点 {node_id}（{klass}）的 {name} 指向不存在的节点 {origin}，已跳过")
                continue
            spec = spec_at.get(name)
            vtype = str(spec[0]) if spec else str(value[2] if len(value) > 2 else "*")
            if isinstance(spec[0] if spec else "", (list, tuple)):
                vtype = "COMBO"
            rows.append({"name": name, "type": vtype,
                         "origin": origin, "slot": int(value[1])})
        # 前端按数组顺序画锚点，按定义顺序排最贴近作者原本的图
        rows.sort(key=lambda row: rank.get(row["name"], 10 ** 6))
        wiring[node_id] = rows

    # ---- 连线：先给每条连线上号，再回填两端的槽位引用
    links: list[list[Any]] = []
    out_links: dict[str, dict[int, list[int]]] = {node_id: {} for node_id in node_ids}
    next_link = 1
    edges: list[tuple[str, str]] = []
    for node_id in node_ids:
        for index, row in enumerate(wiring[node_id]):
            row["link"] = next_link
            links.append([next_link, int(row["origin"]), row["slot"],
                          int(node_id), index, row["type"]])
            out_links.setdefault(row["origin"], {}).setdefault(row["slot"], []).append(next_link)
            edges.append((row["origin"], node_id))
            next_link += 1

    order = _topo_order(node_ids, edges)
    layer = _layers(node_ids, edges)
    row_cursor: dict[int, int] = {}

    nodes: list[dict] = []
    for node_id in sorted(node_ids, key=lambda n: (layer[n], order[n])):
        body = graph[node_id]
        klass = str(body.get("class_type") or "")
        node_info = info.get(klass) or {}
        specs = _input_specs(node_info)
        inputs = body.get("inputs") or {}

        # 控件数组：顺序按 required → optional；seed 后面补一格 control_after_generate。
        #
        # 这里判「是不是控件」不看类型声明，只看**值**：API 图里连线的值一定是
        # `["7", 0]` 这种形状，标量就一定是控件值。类型表不靠谱——新版把下拉改成了
        # `COMFY_DYNAMICCOMBO_V3`、`COMFY_MULTISELECT` 这类动态类型，按名字认不出来，
        # 依它就会把 `selection` 整个漏掉。
        values: list[Any] = []
        named: dict[str, Any] = {}
        if not specs:
            # 问不到定义（自定义节点没装、或 ComfyUI 没连）：只写具名值。
            # 硬按 API 的键序塞进 widgets_values 是危险的 —— 顺序无从得知，值会落到
            # 别的控件上（`selection.tau` 可能被填进 `selection`）。新版前端读
            # `widgets_values_named` 照样能把参数还原回来。
            named = {str(key): value for key, value in inputs.items()
                     if not _is_link(value) and str(key) not in _RUNTIME_KEYS}
        seen: set[str] = set()
        for name, spec, is_widget in specs:
            value = inputs.get(name, _MISSING)
            if value is not _MISSING and _is_link(value):
                continue                  # 接成连线了：它属于 inputs 数组，不占控件位
            if value is _MISSING:
                if not is_widget:
                    continue              # 连线孔没接：不占控件位
                value = _default_of(spec)  # 控件必须有位置，缺值补默认，否则后面全左移
            values.append(value)
            named[name] = value
            seen.add(name)
            if name in CONTROL_AFTER or _options(spec).get("control_after_generate"):
                values.append("fixed")
                named["control_after_generate"] = "fixed"
        # 定义表没覆盖到的标量（点分参数 `selection.tau`、动态类型多出来的键）：
        # 追加到末尾。位置对不齐老前端，但新版按名字读，不会丢参数。
        for key, value in inputs.items():
            key = str(key)
            if key in seen or key in _RUNTIME_KEYS or _is_link(value):
                continue
            values.append(value)
            named[key] = value

        column = layer[node_id]
        row = row_cursor.get(column, 0)
        row_cursor[column] = row + 1

        outputs = []
        out_types = node_info.get("output") or []
        out_names = node_info.get("output_name") or out_types
        slots: dict[int, list[int]] = out_links.get(node_id) or {}
        used = sorted(slots) or list(range(len(out_types)))
        for slot_index in used:
            if slot_index < len(out_types):
                out_type = str(out_types[slot_index])
                out_name = str(out_names[slot_index]) if slot_index < len(out_names) else out_type
            else:
                out_type, out_name = "*", "OUTPUT"
            outputs.append({"name": out_name, "type": out_type,
                            "slot_index": slot_index, "links": slots.get(slot_index) or []})

        node: dict[str, Any] = {
            "id": int(node_id),
            "type": klass,
            "pos": [60 + column * COL_STEP, 80 + row * ROW_STEP],
            "size": [NODE_W, NODE_H],
            "flags": {},
            "order": order[node_id],
            "mode": 0,
            "inputs": [{"name": row_["name"], "type": row_["type"], "link": row_["link"]}
                       for row_ in wiring[node_id]],
            "outputs": outputs,
            "properties": {"Node name for S&R": klass},
            "widgets_values": values,
            "widgets_values_named": named,
        }
        node_title = str((body.get("_meta") or {}).get("title") or "")
        if node_title and node_title != klass:
            node["title"] = node_title
        nodes.append(node)

    if missing:
        preview = "、".join(sorted(missing)[:6])
        more = f" 等 {len(missing)} 类" if len(missing) > 6 else ""
        notes.append(f"本机没有这些节点类，编辑时会显示为缺失：{preview}{more}")
    if any(row["type"] == "*" for node in wiring.values() for row in node):
        notes.append("有连线问不到类型（节点不在本机定义表里），已按 * 写，编辑器可能会重连一次")

    ui = {
        "id": title or "libtv-workflow",
        "revision": 0,
        "last_node_id": max((int(node_id) for node_id in node_ids), default=0),
        "last_link_id": next_link - 1,
        "nodes": nodes,
        "links": links,
        "groups": [],
        "config": {},
        "extra": {"ds": {"scale": 1.0, "offset": [0, 0]}},
        "version": 0.4,
    }
    return ui, notes


def slug_of(name: str) -> str:
    """平台里的工作流名 → 写进 ComfyUI 的文件名。

    保留中文（ComfyUI 的 userdata 接口认 URL 编码后的 UTF-8），只把路径分隔符和
    会破坏文件名的字符换掉：这份文件用户要在 ComfyUI 的列表里靠名字找到。
    """
    raw = str(name or "").replace("\\", "/").split("/")[-1]
    if raw.endswith(".json"):
        raw = raw[:-5]
    cleaned = "".join("_" if ch in '<>:"/\\|?*' else ch for ch in raw).strip(" ._")
    return cleaned or "libtv-workflow"
