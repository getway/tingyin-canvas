# -*- coding: utf-8 -*-
"""锚点窗自动补偿：请求时长 +0.9167s，驱动音前接上一段尾音。

问题
----
H3 的段间锚点会占掉开头 22 帧（0.9167s @24fps），`H3AnchorTrim` 把这段从画面
**和**音频里一起裁掉。驱动音频按「本段起点」切、画面又被裁掉开头，接回母带就
整体晚 0.9167s（11-24 实测：段 2 从 12.5s 切，输出实际起点 13.42s，口型全错）。

半壶纱 B4 的解法：喂给模型的音频先含 0.9167s 上一段尾音，锚点裁掉的正好是这段
重叠，裁完音画都落回本段起点，零偏移。本模块把这一步做成提交前的自动处理：

    接续源尾音(0.9167s) + 本段驱动音  →  拼成一个 wav  →  写回 drive_audio
    请求时长 + 0.9167（132 自动加，224 按 17k+5 算帧，920 裁掉 22 帧）

    声明 quantize 时（2026-11-30）：132 直接写网格总长，锚点窗保持 22 帧不动，
    网格差额由驱动音**尾部**补静音补齐 —— 生成帧数与音频窗精确等长，模型没有
    空档可消化。差额绝不能靠拉长锚点窗补：910 固定只裁 22 帧，窗拉多长它都
    裁 22 帧，多出的上一段尾音会留在出片开头（实测口型提前 200~500ms）。

契约声明（模板同名 `.config.json`，没有这条的模板完全不受影响）：

    "anchor_window": {"frames": 22, "fps": 24, "overlap_audio": true,
                      "style_anchor": true}

`overlap_audio=false` 的模板（WF-15 这种不吃驱动音的）只做时长补偿，音频不动。
`style_anchor=true` 的模板在「本段一张参考图都没挂」时，抽接续源**尾帧**补一张参考图：
锚点保证的是动作连续，画风没有任何东西钉住（那 22 帧只是条件，生成完就被裁掉），
零参考段的画风只能听天由命 —— 2026-11-28「段间衔接变日漫」就是这么来的。
"""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import tempfile
from pathlib import Path
from typing import Optional

from . import config, diag, media, media_tools, node_meta, procutil, workflow_probe


class AnchorError(Exception):
    """拼不出重叠音频（缺 ffmpeg / 素材读不到）。调用方翻成 400 中文原因。"""


# 输出默认档：拿不到驱动音参数时的兜底。48k 立体声是 ComfyUI 音频链的通用档。
DEFAULT_RATE = 48000
DEFAULT_CHANNELS = 2


def window_of(workflow: str) -> Optional[dict]:
    """读模板契约里的锚点窗声明；没有就返回 None。"""
    raw = _contract(workflow)
    win = raw.get("anchor_window") if isinstance(raw, dict) else None
    if not isinstance(win, dict):
        return None
    try:
        frames = int(win.get("frames") or 22)
        fps = float(win.get("fps") or 24)
    except (TypeError, ValueError):
        return None
    if frames <= 0 or fps <= 0:
        return None
    quant = _quantize_of(win, fps)
    return {
        "frames": frames,
        "fps": fps,
        "seconds": round(frames / fps, 6),
        "overlap_audio": bool(win.get("overlap_audio")),
        "style_anchor": bool(win.get("style_anchor")),
        "quantize": quant,
    }


def _quantize_of(win: dict, fps: float) -> Optional[dict]:
    """契约里的出帧网格声明；没有声明返回 None（不做网格对齐）。

    {"mod": 17, "offset": 5} 表示出帧数被量化到 `17k+5`。这是 H3 采样链的
    协议常量（模板 224 表达式同一张网格），放声明里而不是代码里，别的网格
    （比如 8 的倍数）来时只改契约。
    """
    raw = win.get("quantize")
    if not isinstance(raw, dict):
        return None
    try:
        mod = int(raw.get("mod") or 0)
        offset = int(raw.get("offset") or 0)
    except (TypeError, ValueError):
        return None
    if mod <= 0 or offset < 0 or offset >= mod:
        return None
    return {"mod": mod, "offset": offset, "fps": fps}


def _contract(workflow: str) -> dict:
    """模板同名 `.config.json` 的内容；读不到就返回空 dict（当作没有锚点窗）。"""
    from .workflows import path_of

    try:
        wf_path = path_of(workflow)
    except Exception:  # noqa: BLE001 - 模板不存在时这里不该先炸，留给组图那步报
        return {}
    cfg_path = wf_path.with_name(wf_path.stem + ".config.json")
    if not cfg_path.is_file():
        return {}
    try:
        with open(cfg_path, "r", encoding="utf-8") as handle:
            return json.load(handle) or {}
    except (OSError, json.JSONDecodeError) as exc:
        diag.note("anchor_overlap.read", exc, str(cfg_path))
        return {}


def compensate(workflow: str, request: dict) -> dict:
    """按契约给请求补上锚点窗：重叠音频 + 时长。就地改 request 并返回它。

    只加时长不加音频是**错的**：模板的 920 会把音频一起裁掉，音频不含重叠时
    裁完就整体晚 0.9167s。所以「拼音频失败」必须报错，不能静默降级。

    两条落点都要覆盖（2026-11-25 补）：应用页/外部脚本走 `vars`（`drive_audio`
    是文件名、`duration_seconds` 是数值）；**画布走 `params`**（`drive_audio` 是
    `["9110", 0]` 这样的引用，指向一台 LoadAudio，时长落在 `132.value`）。
    早先只认 `vars`，于是在画布上点生成时整段补偿被静默跳过 —— 接口通、日志干净、
    出来还是整体晚 0.9167s。落点按契约 `standard` 表取，不写死节点号。
    """
    win = window_of(workflow)
    if not win:
        return request
    seconds = win["seconds"]
    quant = win.get("quantize")
    note_quant = None
    total = None
    if quant:
        # 出帧网格对齐（2026-11-30，二版修正）：请求时长+锚点窗后若不落在网格上，
        # 模板的取整表达式会**向上**凑到 17k+5，生成比音频窗长 0.17~0.46s —— 多出
        # 的空档由模型自行消化，口型整体漂移（S8 实测前 2s 唇动超前 400ms）。
        # 牡丹亭铁律「窗长必须 = 实际生成时长」。但补齐方向有讲究：
        #   ① 锚点窗 seconds 保持 22 帧不动 —— 910/920 固定只裁契约帧数，窗被
        #      拉长它也只裁 22 帧，多出的上一段尾音留在出片开头（一版实测：
        #      模型音轨落点提前 200~500ms，方向性错误）。
        #   ② 时长落点直接写网格总长 total = grid(用户时长 + 22帧)，224 换算幂等。
        #   ③ 驱动音尾部补/裁静音到 total - 22帧（_concat 的 total 语义），
        #      尾部静音落在段尾，不进前段口型区。
        # 读不到用户时长就不对齐，维持原行为（+0.9167 不动网格）。
        user_seconds = _user_seconds(request, workflow)
        if user_seconds is not None:
            total = _grid_seconds(user_seconds + seconds, quant)
            note_quant = dict(quant, total=total)
    merged = ""
    if win["overlap_audio"]:
        merged = _overlap_audio(request, workflow, seconds, total)
    if not merged and note_quant and win["overlap_audio"]:
        # 吃驱动音的模板没拼出重叠音频（缺接续源/驱动音等）：网格对齐就不成立
        # —— 时长写了网格总长而音频没跟上，音画照样错位。回退原行为。
        # 不吃驱动音的模板（WF-15）没有「音频窗」这回事，对齐照常生效。
        note_quant = None
        total = None
    # 时长补偿必须跟音频成对：没有重叠音就不要把请求拉长（那是旧错位）。
    if merged or not win["overlap_audio"]:
        # quantize 模式下落点值还是用户时长 D，要加的增量 = total - D
        # （非 quantize 时 total 为 None，加的还是锚点窗 22 帧）。
        add = round(total - user_seconds, 6) if total is not None else seconds
        _add_window(request, workflow, add)
    note = {
        "frames": win["frames"], "fps": win["fps"],
        "seconds": seconds, "overlap_audio": bool(merged),
        "source": Path(merged).name if merged else "",
    }
    if note_quant:
        note["quantize"] = note_quant
    if win["style_anchor"]:
        note["style_anchor"] = _style_anchor(request, workflow)
    request["anchor_window"] = note
    return request


# ------------------------------------------------------------------ 风格锚


def _style_anchor(request: dict, workflow: str) -> str:
    """本段一张参考图都没挂时，抽接续源尾帧当参考图，返回执行端文件名。

    锚点窗保证的是**动作**连续：尾 22 帧钉进 latent，生成完又被 920 整段裁掉，
    所以画风一个像素都不会从前一段继承过来。前一段是实拍、这一段零参考，
    模型就按自己的默认审美出图 —— 「段间接续变日漫」是这个机制的直接后果，
    不是模型抖动。

    补的是**尾帧**而不是首帧：它既是「接着演的那一画面」，也带着上一段真实的
    影调与光比，比任何文字风格锁都直接。用户自己挂了图就完全不动 —— 这是兜底，
    不是替他做选择。任何一步失败都不阻断出片（diag 记一条，返回空串）。
    """
    params = request.get("params")
    if not isinstance(params, dict) or not params:
        return ""
    slots = _ref_slots(workflow, "ref_image_")
    if not slots:
        return ""
    if any(_slot_value(params, node_id, path) for node_id, path in slots):
        return ""                                   # 已经有参考图，不插手
    context = _context_name(request, workflow)
    if not context:
        return ""
    try:
        name = _tail_image(context)
    except Exception as exc:  # noqa: BLE001 - 补图是增益，失败不能变成出不了片
        diag.note("anchor_overlap.style_anchor", exc, context)
        return ""
    if not name:
        return ""
    node_id, path = slots[0]
    loader = str(_next_node_id(params))
    params[loader] = {"class_type": "LoadImage",
                      "inputs": {"image": name, "upload": "image"}}
    if not _slot_write(params, node_id, path, [loader, 0]):
        return ""
    return name


def _ref_slots(workflow: str, prefix: str) -> list[tuple[str, str]]:
    """契约 `standard` 里所有以 prefix 开头的标准变量落点，按声明顺序。"""
    out: list[tuple[str, str]] = []
    for entry in _contract(workflow).get("standard") or []:
        if not isinstance(entry, dict) or not str(entry.get("var") or "").startswith(prefix):
            continue
        node_id = str(entry.get("node") or "")
        path = str(entry.get("input") or "")
        if node_id and path:
            out.append((node_id, path))
    return out


def _next_node_id(params: dict) -> int:
    """图里没用过的空号（最大数字键 + 1）。"""
    nums = [int(key) for key in params if str(key).isdigit()]
    return (max(nums) + 1) if nums else 9000


def _tail_image(context: str) -> str:
    """接续源尾帧 → 执行端 input 里的 PNG 文件名；抽不出就返回空串。

    名字按文件指纹算，同一段源片重复提交直接复用，不重复解码。
    """
    from . import comfy

    source = _local_path(context)
    if not source:
        return ""
    name = f"anchor_style_{_file_key(source)}.png"
    target = media.media_path_for_save(name, "input")
    if not (target.is_file() and _size_ok(target)):
        png = media_tools.extract_frame(source, at="last")
        if not png:
            return ""
        try:
            target.write_bytes(png.read_bytes())
        finally:
            _unlink(png)
    return comfy.upload_path(name, target, "image/png")


def _file_key(path: Path) -> str:
    digest = hashlib.sha1()
    try:
        stat = path.stat()
        digest.update(f"{path.name}|{stat.st_size}|{int(stat.st_mtime)}".encode("utf-8"))
    except OSError:
        digest.update(path.name.encode("utf-8"))
    return digest.hexdigest()[:12]


# --------------------------------------------------------------------- 内部


def _grid_seconds(seconds: float, quant: dict) -> float:
    """把时长向上对齐到出帧网格（`17k+5` 这类），返回对齐后的秒数。

    与模板帧数表达式同一方向（向上凑格），保证生成帧数恰好铺满音频窗：
    窗长 = 生成帧数/fps，H3AnchorTrim 裁掉锚点窗后音画同时落回本段起点。
    """
    fps = float(quant.get("fps") or 24)
    mod = int(quant["mod"])
    offset = int(quant["offset"])
    frames = max(offset, int(round(seconds * fps)))
    frames += (offset - frames % mod) % mod
    return round(frames / fps, 6)


def _user_seconds(request: dict, workflow: str) -> Optional[float]:
    """读请求里的用户原始时长（vars 或 params 落点），读不到返回 None。"""
    variables = request.get("vars")
    if isinstance(variables, dict) and "duration_seconds" in variables:
        try:
            return float(variables["duration_seconds"])
        except (TypeError, ValueError):
            return None
    params = request.get("params")
    if not isinstance(params, dict):
        return None
    node_id, input_path = _duration_target(workflow)
    if not node_id:
        return None
    try:
        return float(_slot_value(params, node_id, input_path))
    except (TypeError, ValueError):
        return None


def _overlap_audio(request: dict, workflow: str, seconds: float,
                   total: Optional[float] = None) -> str:
    """把接续源尾音拼到驱动音前，返回执行端文件名；拼不出来返回空串。"""
    context = _context_name(request, workflow)
    variables = request.get("vars")
    # 空 vars={} 不是 vars 形态：resource_spec 组装体两层都带，值其实在 params 里。
    if isinstance(variables, dict) and "drive_audio" in variables:
        drive = str(variables.get("drive_audio") or "").strip()
        if not (drive and context):
            return ""
        merged = _merge(context, drive, seconds, total)
        variables["drive_audio"] = merged
        return merged
    slot = _drive_slot(request, workflow)
    if not slot or not context:
        return ""
    merged = _merge(context, slot["name"], seconds, total)
    # 写回跟着节点自己的形态走：完整节点写 inputs.audio；补丁节点
    # `{"9060": {"audio": ...}}` 本来就平层，写 inputs.audio 会落空。
    node = slot["node"]
    if isinstance(node.get("inputs"), dict) and ("audio" in node["inputs"] or node.get("class_type")):
        node["inputs"]["audio"] = merged
    else:
        node["audio"] = merged
    return merged


def _add_window(request: dict, workflow: str, seconds: float) -> None:
    """把锚点窗加进请求时长（vars 与 params 两条落点都认）。"""
    variables = request.get("vars")
    if isinstance(variables, dict) and "duration_seconds" in variables:
        try:
            variables["duration_seconds"] = round(float(variables["duration_seconds"]) + seconds, 4)
        except (TypeError, ValueError):
            pass
        return
    params = request.get("params")
    if not isinstance(params, dict):
        return
    node_id, input_path = _duration_target(workflow)
    if not node_id:
        return
    try:
        total = round(float(_slot_value(params, node_id, input_path)) + seconds, 4)
    except (TypeError, ValueError):
        return
    _slot_write(params, node_id, input_path, total)


def _drive_slot(request: dict, workflow: str) -> Optional[dict]:
    """画布通道：按契约找到装驱动音的那台 LoadAudio，返回节点与当前文件名。

    契约落点的值有两种形态：
      * 引用式 `["9110", 0]`：再走一层到 9110 节点的 `inputs.audio` 才是文件名；
      * 补丁式（resource_spec 组装的提交体）：`9060.audio` 直接就是文件名，节点
        对象可能只有 `{"audio": "x.wav"}` 这一层键，没有 `class_type` / `inputs`。
    早先只认引用式，补丁式读不到驱动音 → 整段锚点补偿（重叠音频 + 时长对齐）
    被静默跳过，续段出片比驱动音短 6–17 帧（25s 整曲少 0.8s，口型整体晚 0.92s）。
    契约里没有 drive_audio（WF-15 这种不吃驱动音的）时返回 None，调用方据此
    只做时长补偿。
    """
    params = request.get("params")
    if not isinstance(params, dict):
        return None
    node_id, input_path = _standard(workflow, "drive_audio")
    if node_id:
        value = _slot_value(params, node_id, input_path)
        if isinstance(value, str) and value.strip() and not value.strip().isdigit():
            node = params.get(node_id)
            if not isinstance(node, dict):
                node = {}
                params[node_id] = node
            return {"node": node, "name": value.strip()}
        target = _ref_node(value)
        node = params.get(target) if target else None
        if isinstance(node, dict):
            name = _audio_name(node)
            if name:
                return {"node": node, "name": name}
    # 退路：整张图只有一台 LoadAudio，那它只能是驱动音。
    audios = [value for value in params.values()
              if isinstance(value, dict) and value.get("class_type") == "LoadAudio"]
    if len(audios) == 1:
        name = _audio_name(audios[0])
        if name:
            return {"node": audios[0], "name": name}
    return None


def _audio_name(node: dict) -> str:
    inputs = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
    return str(inputs.get("audio") or node.get("audio") or "").strip()


def _duration_target(workflow: str) -> tuple[str, str]:
    """「这次申请几秒」的落点：契约声明优先，其次图上真的装秒数的那个旋钮。

    以前契约没声明就退回写死的 "132"（H3 模板的 PrimitiveInt）。模板换一颗旋钮就
    读到 None —— 时长补偿静默跳过，接续段短 0.9167s 而没有任何报错。
    """
    node_id, path = _standard(workflow, "duration_seconds")
    if node_id and path:
        return node_id, path
    graph = _graph(workflow)
    hit = workflow_probe.field_target(graph, workflow_probe.DURATION_FIELDS) if graph else None
    return (str(hit[0]), str(hit[1])) if hit else ("", "")


_GRAPH_CACHE: dict = {}


def _graph(workflow: str) -> dict:
    """模板图本身（只读、按名字缓存）。没有契约作伴时，锚点补偿只能自己读图。"""
    name = str(workflow or "")
    if not name:
        return {}
    cached = _GRAPH_CACHE.get(name)
    if cached is not None:
        return cached
    from .workflows import load

    try:
        graph = load(name)
    except Exception as exc:  # noqa: BLE001 - 模板读不到时上层会报，这里只当没有
        diag.note("anchor_overlap.graph", exc, name)
        graph = {}
    graph = graph if isinstance(graph, dict) else {}
    if len(_GRAPH_CACHE) > 32:
        _GRAPH_CACHE.clear()
    _GRAPH_CACHE[name] = graph
    return graph


def _standard(workflow: str, var: str) -> tuple[str, str]:
    """契约 `standard` 表里某个标准变量的落点 (节点号, 输入名)。"""
    contract = _contract(workflow)
    for entry in contract.get("standard") or []:
        if not isinstance(entry, dict) or str(entry.get("var") or "") != var:
            continue
        return str(entry.get("node") or ""), str(entry.get("input") or "")
    return "", ""


def _slot_value(params: dict, node_id: str, path: str):
    """读契约落点。两种 params 形态都要认：

    - 补丁形态（`resource_spec` 组装的）：`{"136": {"ref_images.ref_image_0": [...]}}`
    - 完整节点形态（模板自带锚点链 / 外部直连）：`{"136": {"class_type": ..., "inputs": {...}}}`

    早先只读顶层，于是完整节点形态下读什么都拿不到 —— 时长补偿会静默跳过，
    接续段短 0.9167s 而没有任何报错。
    """
    node = params.get(node_id)
    if not isinstance(node, dict):
        return None
    if path in node:
        return node[path]
    inputs = node.get("inputs")
    if isinstance(inputs, dict):
        return inputs.get(path)
    return None


def _slot_write(params: dict, node_id: str, path: str, value) -> bool:
    """写契约落点：键在哪一层就写哪一层；两层都没有时按补丁形态写顶层。

    完整节点（带 `class_type`）的输入在 `inputs` 下，往顶层写会被 apply_params
    当成一个新键丢掉；补丁节点没有 `inputs`，往顶层写才是对的。
    """
    node = params.get(node_id)
    if not isinstance(node, dict):
        # 没挂参考图时 resource_spec 不会给这个节点留补丁键，得自己建：
        # 只写落点键、不带 class_type，apply_params 会把它合并到模板里的同号节点。
        node = {}
        params[node_id] = node
    if path in node:
        node[path] = value
        return True
    inputs = node.get("inputs")
    if isinstance(inputs, dict) and (path in inputs or node.get("class_type")):
        inputs[path] = value
        return True
    node[path] = value
    return True


def _ref_node(ref) -> str:
    """`["9110", 0]` / `"9110,0"` / `"9110"` 都取节点号。"""
    if isinstance(ref, (list, tuple)):
        head = str(ref[0]) if ref else ""
    else:
        head = str(ref or "").split(",")[0]
    head = head.strip()
    return head if head.isdigit() else ""


# --------------------------------------------------------------------- 内部

def _context_name(request: dict, workflow: str = "") -> str:
    """接续源在请求里的位置：契约声明优先，其次「图里那台没被参考槽占用的视频加载器」。

    两种 params 形态都要认：补丁层写的是扁平 `{"file": "x.mp4"}`（走 apply_params 合并），
    模板自带锚点链的提交体里是完整节点 `{"class_type": "LoadVideo", "inputs": {"file": ...}}`。
    早先只认前一种，于是「模板自带锚点链」那条路上风格锚永远拿不到源文件名。

    节点号不写死：以前是「key == 900 就算接续源」，模板换个编号就读不到，风格锚静默
    失效。现在先问契约（`context_video` 的落点），问不到才在图上找**唯一**那台没有
    被任何参考槽引用的视频加载器；有多台就如实返回空串，不猜。
    """
    params = request.get("params") if isinstance(request.get("params"), dict) else {}
    node_id = _standard(workflow, "context_video")[0] if workflow else ""
    if node_id:
        name = _video_name(params.get(node_id))
        if name:
            return name
    referenced = set(_link_ids(params))
    loose: list[str] = []
    for key, value in params.items():
        if not str(key).isdigit() or str(key) in referenced:
            continue
        if not isinstance(value, dict):
            continue
        if node_meta.kind_of(str(value.get("class_type") or "")) not in ("", "video"):
            continue
        name = _video_name(value)
        if name:
            loose.append(name)
    if len(loose) == 1:
        return loose[0]
    variables = request.get("vars") if isinstance(request.get("vars"), dict) else {}
    return str(variables.get("context_video") or "").strip()


def _video_name(node) -> str:
    """一台（可能只是补丁的）视频加载节点当前指向的文件名。"""
    if not isinstance(node, dict):
        return ""
    name = node_meta.filename_of(node)
    if name:
        return name
    inputs = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
    for field in ("file", "video", "video_file"):
        value = node.get(field) if field in node else inputs.get(field)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def _link_ids(value) -> list[str]:
    """params 里所有连线引用的节点号（含嵌套补丁）。"""
    out: list[str] = []
    if isinstance(value, dict):
        for sub in value.values():
            out.extend(_link_ids(sub))
    elif isinstance(value, list):
        if len(value) == 2 and str(value[0]).isdigit() and isinstance(value[1], int):
            out.append(str(value[0]))
        else:
            for sub in value:
                out.extend(_link_ids(sub))
    return out


def _local_path(name: str) -> Optional[Path]:
    """ComfyUI 文件名 → 本地路径；本地没有再去执行端拉一份。"""
    if not name:
        return None
    path = media.resolve_comfy_local(name, "input")
    if path:
        return path
    try:
        from . import comfy
        got = comfy.view(name, "input")
    except Exception as exc:  # noqa: BLE001 - 拉不到就按「素材读不到」报
        diag.note("anchor_overlap.view", exc, name)
        return None
    if not got:
        return None
    data, _ctype = got
    fd, raw = tempfile.mkstemp(prefix="anchor_src_", suffix=Path(name).suffix or ".bin")
    os.close(fd)
    out = Path(raw)
    out.write_bytes(data)
    return out


def _probe_audio(path: Path) -> tuple[int, int]:
    """驱动音的采样率与声道数；探不到就退回通用档（48k 立体声）。"""
    probe = media_tools.ffprobe_exe()
    if probe:
        cmd = [probe, "-v", "error", "-select_streams", "a:0",
               "-show_entries", "stream=sample_rate,channels",
               "-of", "default=nw=1", str(path)]
        try:
            proc = procutil.run_hidden(cmd, timeout=20)
        except (OSError, subprocess.SubprocessError):
            proc = None
        if proc is not None and proc.returncode == 0:
            rate, channels = DEFAULT_RATE, DEFAULT_CHANNELS
            for line in (proc.stdout or b"").decode("utf-8", "ignore").splitlines():
                key, _, value = line.partition("=")
                value = value.strip()
                if not value.isdigit():
                    continue
                if key == "sample_rate":
                    rate = int(value)
                elif key == "channels":
                    channels = int(value)
            if 8000 <= rate <= 192000 and 1 <= channels <= 8:
                return rate, channels
    return DEFAULT_RATE, DEFAULT_CHANNELS


def _silence(seconds: float, rate: int, channels: int) -> Optional[Path]:
    ff = media_tools.ffmpeg_exe()
    if not ff:
        return None
    fd, raw = tempfile.mkstemp(prefix="anchor_sil_", suffix=".wav")
    os.close(fd)
    out = Path(raw)
    layout = "mono" if channels == 1 else "stereo"
    cmd = [ff, "-hide_banner", "-loglevel", "error", "-y",
           "-f", "lavfi", "-t", f"{seconds:.6f}",
           "-i", f"anullsrc=r={rate}:cl={layout}",
           "-c:a", "pcm_s16le", str(out)]
    if not _run_ok(cmd):
        _unlink(out)
        return None
    return out if _size_ok(out) else None


def _concat(tail: Path, drive: Path, rate: int, channels: int, seconds: float,
            total: Optional[float] = None) -> Optional[Path]:
    """尾音 + 驱动音拼一条 wav，尾音长度**精确**补到锚点窗。

    为什么要在图里 `atrim+apad` 再算一遍长度：AAC 解码出来的尾段实测比标称短
    10~20ms（实测 2.52s 的片子取 0.917s 只拿到 0.897s）。短这 20ms，裁完 22 帧后
    驱动音就比画面早两成帧 —— 单看一帧不明显，连着几段接就累积成「口型追不上」。
    补的静音落在**尾音末尾**，正好在 920 裁掉的窗口里，不会进成片。

    `total`（2026-11-30，quantize 契约）：拼接结果的**总长**目标。牡丹亭铁律
    「窗长必须 = 实际生成时长」：驱动音比本段短/长时，差额在尾部补静音/裁齐，
    保证整条 wav 精确等于网格生成时长 —— 模型不再有空档可消化，口型不漂。
    不传 total 维持旧行为（尾音补齐 + 驱动音原样）。
    """
    ff = media_tools.ffmpeg_exe()
    if not ff:
        return None
    fd, raw = tempfile.mkstemp(prefix="anchor_join_", suffix=".wav")
    os.close(fd)
    out = Path(raw)
    layout = "mono" if channels == 1 else "stereo"
    drive_chain = (f"[1:a]aformat=sample_rates={rate}:channel_layouts={layout}[d];")
    if total:
        drive_chain = (f"[1:a]aformat=sample_rates={rate}:channel_layouts={layout},"
                       f"apad=whole_dur={max(total - seconds, 0):.6f},"
                       f"atrim=end={max(total - seconds, 0):.6f}[d];")
    graph = (f"[0:a]aformat=sample_rates={rate}:channel_layouts={layout},"
             f"atrim=end={seconds:.6f},apad=whole_dur={seconds:.6f}[t];"
             f"{drive_chain}"
             f"[t][d]concat=n=2:v=0:a=1[o]")
    cmd = [ff, "-hide_banner", "-loglevel", "error", "-y",
           "-i", str(tail), "-i", str(drive),
           "-filter_complex", graph, "-map", "[o]",
           "-c:a", "pcm_s16le", str(out)]
    if not _run_ok(cmd, 180):
        _unlink(out)
        return None
    return out if _size_ok(out) else None


def _merge(context: str, drive: str, seconds: float,
           total: Optional[float] = None) -> str:
    """拼出带重叠的驱动音并传到执行端，返回 ComfyUI 侧文件名。

    `total`：quantize 契约下拼接结果的目标总长（= 网格生成时长），尾音补齐
    锚点窗后驱动音再补/裁静音到总长；不传则驱动音原样接在窗后。
    """
    ctx_path = _local_path(context)
    drive_path = _local_path(drive)
    if not ctx_path or not drive_path:
        raise AnchorError("锚点接续需要上一段成片与驱动音频，但有一个读不到；"
                          "请确认接续源与音频都已上传")
    rate, channels = _probe_audio(drive_path)
    name = _merged_name(ctx_path, drive_path, seconds, total)
    target = media.media_path_for_save(name, "input")
    if not (target.is_file() and _size_ok(target)):
        if not media_tools.ffmpeg_exe():
            # 请求线程里不阻塞等下载：踢一次后台自动安装，把进度/失败原因带回提示
            installing = False
            detail = ""
            try:
                from . import ffmpeg_setup
                st = ffmpeg_setup.ensure()
                installing = bool(st.get("installing"))
                detail = str(st.get("error") or "")
            except Exception:  # noqa: BLE001 - 状态查询失败不影响主提示
                pass
            if installing:
                raise AnchorError("锚点接续需要 ffmpeg 拼接重叠音频；程序正在后台自动安装 ffmpeg，"
                                  "装好后重新提交即可（无需手动安装）")
            suffix = f"自动安装失败：{detail}" if detail else "自动安装未启动（SIMPLE_FFMPEG_AUTOINSTALL=0 或当前平台无默认源）"
            raise AnchorError("锚点接续需要 ffmpeg 拼接重叠音频；" + suffix +
                              "；可设置 SIMPLE_FFMPEG_URL 指定下载源，或把 ffmpeg/ffprobe 放进 tools/ffmpeg/bin")
        tail = _tail_audio(ctx_path, seconds, rate, channels)
        if not tail:
            raise AnchorError("重叠音频拼接失败：ffmpeg 取不到接续源的尾音（检查执行端/本机临时目录）")
        try:
            joined = _concat(tail, drive_path, rate, channels, seconds, total)
            if not joined:
                raise AnchorError("重叠音频拼接失败：驱动音频可能不是 ffmpeg 能解的格式")
            target.write_bytes(joined.read_bytes())
        finally:
            _unlink(tail)
    from . import comfy
    return comfy.upload_path(name, target, "audio/wav")


def _tail_audio(context: Path, seconds: float, rate: int, channels: int) -> Optional[Path]:
    """取接续源尾部 seconds 秒的音轨；接续源没音轨就补等长静音（不阻断出片）。"""
    if not media_tools.has_audio(context):
        diag.note("anchor_overlap.no_audio", Path(context).name, "接续源无音轨，锚点窗补静音")
        return _silence(seconds, rate, channels)
    total = media_tools.probe_duration(context) or 0.0
    if total <= seconds:
        # 接续源比锚点窗还短：裁不出够长的尾音，宁可补静音也不要错位
        return _silence(seconds, rate, channels)
    tail = media_tools.trim_audio(context, total - seconds, total)
    return tail or _silence(seconds, rate, channels)


def _merged_name(context: Path, drive: Path, seconds: float,
                 total: Optional[float] = None) -> str:
    """按「两个素材 + 锚点窗」算名字：同一对素材重复提交直接复用，不重复跑 ffmpeg。"""
    digest = hashlib.sha1()
    for path in (context, drive):
        try:
            stat = path.stat()
            digest.update(f"{path.name}|{stat.st_size}|{int(stat.st_mtime)}".encode("utf-8"))
        except OSError:
            digest.update(path.name.encode("utf-8"))
    digest.update(f"|{seconds:.6f}".encode("utf-8"))
    if total:
        digest.update(f"|T{total:.6f}".encode("utf-8"))
    return f"anchor_{digest.hexdigest()[:12]}.wav"


def _run_ok(cmd: list[str], timeout: float = 180.0) -> bool:
    try:
        proc = procutil.run_hidden(cmd, timeout=timeout)
    except (OSError, subprocess.SubprocessError) as exc:
        diag.note("anchor_overlap.run", exc, " ".join(cmd[:3]))
        return False
    if proc.returncode == 0:
        return True
    diag.note("anchor_overlap.run",
              (proc.stderr or b"").decode("utf-8", "ignore")[-300:], " ".join(cmd[:3]))
    return False


def _size_ok(path: Path) -> bool:
    try:
        return path.is_file() and path.stat().st_size > 1024
    except OSError:
        return False


def _unlink(path: Optional[Path]) -> None:
    if not path:
        return
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass
