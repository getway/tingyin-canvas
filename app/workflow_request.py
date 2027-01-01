# -*- coding: utf-8 -*-
"""契约 → 画布执行用的 request 声明（参数落点 + 参考槽）。

从 `workflow_import` 拆出来的纯函数：内置模板（`workflow_builtin`）与用户导入
（`workflow_import`）都要用它生成**同形状**的 request，而 `workflow_import` 间接依赖
`workflow_builtin` —— 两边都要这一块，所以它自己成一片叶子（只读 `workflow_slots` 与
`workflow_spec`）。`workflow_import` 仍然导出同名符号，老调用方一行不用改。
"""
from __future__ import annotations

import re

from . import workflow_slots, workflow_spec

SINGLE_VARS = workflow_spec.SINGLE_SLOT_VARS

CANVAS_INPUT_ALIASES: dict[str, tuple[str, ...]] = {
    "prompt": ("prompt",),
    "seed": ("seed",),
    "width": ("width",),
    "height": ("height",),
    "aspect_ratio": ("aspect_ratio",),
    "megapixels": ("megapixels",),
    "duration": ("duration_seconds", "duration"),
    # 画布「张数」是标准面，不认模板里 c_batch_size 这种自定义名。契约只要
    # 声明了 batch_size 标准变量，这里就把它翻译成 request.params.batch_size。
    "batch_size": ("batch_size",),
    # 「二采升格」开关（带二采链的模板才声明）：画布同样按标准变量名递值。
    "upscale_enabled": ("upscale_enabled",),
}

REF_LOADERS = {
    "images": {"class_type": "LoadImage", "input": "image", "title": "参考图 {n}", "offset": 0},
    "videos": {"class_type": "LoadVideo", "input": "file", "title": "参考视频 {n}", "offset": 20},
    "audios": {"class_type": "LoadAudio", "input": "audio", "title": "参考音频 {n}", "offset": 40},
}

def _max_node_id(workflow: dict) -> int:
    """工作流里最大的数字节点号：新加载节点从它后面排，别撞上模板自己的节点。"""
    ids = [int(str(key)) for key in (workflow or {}) if str(key).isdigit()]
    return max(ids) if ids else 0

def _indexed_slots(rows: list[str]) -> bool:
    """这些槽能不能用「同节点 + 字段 {i}」一个模板表达。

    条件：同一个节点、字段去掉尾部数字后完全一致、且尾部数字正好是 0..n-1。
    只满足前两条也不够 —— 模板里只留 ref_image_0 和 ref_image_3 时，{i} 会写进
    0/1 两个位置，第二张图落错槽。
    """
    if not rows:
        return False
    nodes = {row.partition(".")[0] for row in rows}
    if len(nodes) != 1:
        return False
    fields, indices = set(), []
    for row in rows:
        node, _, field = row.partition(".")
        hit = re.search(r"(\d+)$", field)
        if not hit or hit.start() == 0:
            return False
        fields.add(field[: hit.start()])
        indices.append(int(hit.group(1)))
    if len(fields) != 1:
        return False
    return sorted(indices) == list(range(len(rows)))

def request_of(contract: dict, workflow: dict) -> dict:
    """契约 → 画布执行用的 request 声明（参数落点 + 参考槽）。

    这是「上传什么就能跑什么」的关键一步：以前只有内置模板带 request，上传的
    工作流只能走通用通道，画布的执行链（都走 /resources/compose）拿不到落点。
    契约里 `standard` 已经写明每个变量落在哪个节点的哪个输入，这里只是换个形状。
    """
    standard = contract.get("standard") or []
    by_var: dict[str, str] = {}
    params: dict[str, object] = {}
    slot_rows: dict[str, list[str]] = {"images": [], "videos": [], "audios": []}
    ref_prefix = {"images": "ref_image", "videos": "ref_video", "audios": "ref_audio"}
    # 语义单槽（source_audio / drive_audio）：输入名本身不带下标（`136.drive_audio`），
    # 套不了 ref_image_{i} 那套模板，要记住变量对应的字面落点
    single_slot: dict[str, str] = {}
    # 专用单值通道（接续源 context_video）：独立成桶、单个文件，写进模板里已有的加载节点
    dedicated_slot: dict[str, str] = {}
    # 画布的 values.source 只有一个键，语义是「这次的底料」：
    #   · 图片侧：底图 / 首帧（input_image / first_frame / last_frame）；
    #   · 音频侧：只给 `source_audio`（音色克隆只有这一条人声）；
    #   · 视频侧：`source_video`（视频超分这类「对整段素材做后处理」的模板，
    #     契约里只有这一个素材槽）。
    # `drive_audio` 不进 source：它有 refs.audios + drive 序号那条通道，再写一遍
    # source 会让「第 1 条音频」顶掉真正该进驱动位的第 N 条（2026-12-08 实测：
    # 图文并存的模板把 face.png 写进了 9060.audio）。
    # 以前只认 input_image / source_audio 两个字面名，于是「只有首帧」的模板
    # （h3-flf2v）底图为空；视频超分则整条报「缺少必填参数：源视频」——
    # source_video 三条通道（批量桶 / source / dedicated）都没沾上（2026-12-09 实测）。
    source_image = ""
    source_audio = ""
    source_video = ""
    for item in standard:
        var = str(item.get("var") or "")
        node = str(item.get("node") or "")
        inp = str(item.get("input") or "")
        if not var or not node or not inp:
            continue
        if str(item.get("kind") or "") == "slot":
            for bucket, prefix in ref_prefix.items():
                if var.startswith(prefix):
                    slot_rows[bucket].append(f"{node}.{inp}")
                    break
            else:
                # 语义单槽：编辑类模板的底图落点是画布约定的 source；
                # 首帧 / 尾帧各进一个参考图槽。其余单槽暂无取值通道，先不映射。
                if var in SINGLE_VARS["images"]:
                    # 底图同时也是第 1 个素材槽：不并进 slot_rows 的话，
                    # 后面 2..N 张的序号会整体前移一位（P2 落进 P1 的槽）。
                    # first_frame / last_frame 同理必须都进：只认首帧的话，
                    # 首尾帧模板的第二张图永远接不上（WF-08 实测）。
                    slot_rows["images"].append(f"{node}.{inp}")
                elif var in SINGLE_VARS["audios"]:
                    # 口型/配音模板的音频槽：drive_audio 直接喂音频条件节点，
                    # 不再多一层 ref_audios 列表。丢掉这一条，模板里写死的
                    # audio_mode=lock_source 就没有源音，ComfyUI 只会回一句
                    # `Audio mode lock_source requires drive_audio`。
                    slot_rows["audios"].append(f"{node}.{inp}")
                    single_slot[var] = f"{node}.{inp}"
                # 图片/音频/视频都有「底料」语义（底图 / 首帧 / 音色源 / 源视频）：
                # 画布的素材节点只递上传后的文件名，走 values.source 这一条通道；
                # 缺了它会在组装时报「缺少参数 source」——素材传上去了却落不进加载节点。
                # source_video 也一样：视频超分模板（VID-Upscale-KandinskyVSR2-*）
                # 的契约只有这一个素材槽，以前不认它，values.source 三条通道都
                # 没沾上，提交直接报「缺少必填参数：源视频」（2026-12-09 实测）。
                if var in SINGLE_VARS["images"] and not source_image:
                    source_image = f"{node}.{inp}"
                elif var == "source_audio" and not source_audio:
                    source_audio = f"{node}.{inp}"
                elif var == "source_video" and not source_video:
                    # 与图片底图同通道：进 params["source"]（单文件直写），不进
                    # slot_rows 批量桶——它有自己的加载节点，另插一台等于没接上。
                    source_video = f"{node}.{inp}"
                elif var in workflow_spec.DEDICATED_REF_VARS:
                    # 接续源这类：既不进批量桶（会让参考视频错位），也不能丢
                    # （契约里它是必填，模板里那台 LoadVideo 的输出还连着接续输入）。
                    dedicated_slot[var] = f"{node}.{inp}"
            continue
        by_var[var] = f"{node}.{inp}"

    source_at = source_image or source_audio or source_video
    if source_at:
        params["source"] = source_at
    for canvas_key, names in CANVAS_INPUT_ALIASES.items():
        for name in names:
            if name in by_var:
                # 张数缺省 1：外部调用 / 老前端不递 batch_size 时不能再报缺参，
                # 否则给工作流加一个标准变量就把别的入口全挡在门外。
                params[canvas_key] = ({"at": by_var[name], "default": 1}
                                      if canvas_key == "batch_size" else by_var[name])
                break
    # 契约自定义参数（c_ 前缀）：画布节点里填过的 customParams 用同名键递进来；
    # 没填就吃契约里的默认值（写进声明，别让缺省值变成「缺少参数」挡住执行）
    for item in contract.get("custom") or []:
        name = str(item.get("id") or "")
        targets = item.get("targets") if isinstance(item.get("targets"), list) else None
        if targets:
            # 多落点参数：request 只需要「参数名 → 默认值」的形状（画布按名递值，
            # 写到哪些节点由契约 apply 那一层管），落点列表只是校验齐了。
            if not name or not targets:
                continue
            decl: object = name
            if item.get("default") is not None:
                decl = {"default": item["default"]}
            for key in ("requires_refs", "fallback"):
                if item.get(key) is None:
                    continue
                if not isinstance(decl, dict):
                    decl = {"default": item.get("default")}
                decl[key] = item[key]
            params[name] = decl
            continue
        node, inp = str(item.get("node") or ""), str(item.get("input") or "")
        if not (name and node and inp):
            continue
        at = f"{node}.{inp}"
        decl: object = at
        if item.get("default") is not None:
            decl = {"at": at, "default": item["default"]}
        # 参数的能力边界（需要某类素材才成立 / 没有时回落哪个值）跟着声明一起走：
        # 组装层拿不到这两个键就只能照默认值下发，没有音频的模板会被节点拒掉。
        for key in ("requires_refs", "fallback"):
            if item.get(key) is None:
                continue
            if not isinstance(decl, dict):
                decl = {"at": str(decl)}
            decl[key] = item[key]
        params[name] = decl

    base = _max_node_id(workflow) + 10
    refs: dict[str, dict] = {}
    for bucket, rows in slot_rows.items():
        if not rows:
            continue
        loader = dict(REF_LOADERS[bucket])
        offset = int(loader.pop("offset"))
        loader["id_base"] = base + offset
        spec = {"max": len(rows), "loader": loader}
        if _indexed_slots(rows):
            # 同节点同字段、后缀正好是 0..n-1（H3 的 ref_image_0..8）：一个 {i} 模板够用
            node, _, field = rows[0].partition(".")
            field = re.sub(r"\d+$", "{i}", field)
            spec["slot"] = node + "." + field
        else:
            # 槽位分散在不同节点（qwen 编辑 425/431/447）或同节点不同字段
            # （首尾帧 136.first_frame / 136.last_frame）：{i} 模板会把第 2 张素材
            # 写回第 1 个槽，最后一张覆盖前面所有 —— 必须逐条写明白落点。
            spec["slots"] = list(rows)
            spec["slot"] = rows[0]
        if bucket == "audios" and single_slot.get("drive_audio"):
            # 驱动音占哪一个序号，由它在**契约声明顺序**里的位置决定，不写死 0：
            # 契约把 ref_audio_1 写在 drive_audio 前面时，第 0 条该进 ref 槽、
            # 第 1 条才进 drive；一律写 0 会让前两条音频都灌进 drive_audio，
            # 而 ref_audios.ref_audio_0 永远等不到文件（实测 2026-12-08 审计）。
            drive_at = single_slot["drive_audio"]
            index = rows.index(drive_at) if drive_at in rows else 0
            spec["drive"] = {"index": index, "slot": drive_at,
                             "title": "源音频 drive_audio"}
        if bucket == "videos":
            # 要不要先拆帧，看落点自己声明吃什么（见 workflow_slots.needs_frames）：
            # H3 的 ref_videos 声明成 IMAGE（帧），Wan / LTX 那类声明成 VIDEO。
            # 以前一律插拆帧节点 —— 把 IMAGE 批次写进 VIDEO 口，ComfyUI 直接报类型不符。
            if workflow_slots.video_plan(workflow, rows)["via"]:
                spec["via"] = {"class_type": "GetVideoComponents", "input": "video",
                               "id_base": base + offset + 10, "title": "参考视频帧 {n}"}
        refs[bucket] = spec

    for var, slot in dedicated_slot.items():
        # 专用单值通道：写进模板里**已经存在**的那台加载节点（direct），不新建节点——
        # 它的输出还连着接续输入，另建一台等于没接上。
        refs[var] = {"slot": slot, "max": 1, "direct": True,
                     "title": workflow_spec.SINGLE_SLOT_LABELS.get(var, var)}

    out: dict = {"type": "comfy", "params": params}
    if refs:
        out["refs"] = refs
        # 专用通道不清槽：它的默认值就是模板自带的接续源，用户没传时不该被抹成 null
        out["clear_refs"] = [name for name in refs if name not in dedicated_slot]
    # 契约可带 base_lora（基座/LoRA 落点声明）：上传的模板想支持「换基座挂 LoRA」
    # 就写这份，形状与内置模板一致（unet/clip/lora/samplers/match）。
    base_lora = contract.get("base_lora")
    if isinstance(base_lora, dict) and base_lora:
        out["base_lora"] = dict(base_lora)
        out["ops"] = ["base_lora"]
    return out
