# -*- coding: utf-8 -*-
"""创作台生成入参组装：专业资产设定板（3View/四格/主视角母版/五宫格/纯净单体）、分镜参考图挂载与分辨率。"""
from __future__ import annotations

from typing import Any

from . import studio_gates
from .studio_run import _fill_board_prompts, genre_rules, style_text

VIEW_PROMPT = {
    "front": "单人正面全身定妆照，真人6.5至7.5头身比例，头顶至鞋完整入画，端正站立无动作姿态，只有一个人，不手持道具，纯色中性背景，均匀柔光，无文字无水印",
    "side": "单人严格90度侧面全身定妆照，头部完整入画，头顶至鞋完整入画，端正站立无动作姿态，只有一个人，不手持道具，纯色中性背景，均匀柔光，无文字无水印",
    "back": "单人严格背面全身定妆照，后脑完整入画，头顶至鞋完整入画，端正站立无动作姿态，只有一个人，不手持道具，纯色中性背景，均匀柔光，无文字无水印",
    "face": "单人面部近景大特写，头部占画面高度70%以上，五官骨相发型与皮肤自然纹理清晰，正对镜头中性表情，纯色中性背景，均匀柔光，无文字无水印",
    "wide": "纯无人场景单一平视主视角全景空镜，能同时看见全部固定陈设与空间结构，主光源方向明确，严禁出现任何人物人影动物文字水印，不要多格拼图不要俯视图",
    "detail": "纯无人场景关键陈设细节特写空镜，真实材质与光影质感，严禁人物人手与文字水印",
    "single": "单件道具居中静物实拍图，45度微俯视完整展示唯一一件道具，纯中性哑光单色背景，均匀柔光无过度高光反光，严禁出现任何人物人手肢体剪影或手持展示，无文字无水印",
}
VIEW_ASPECT = {"face": "1:1", "front": "3:4", "side": "3:4", "back": "3:4"}

SHOT_REF_CAP = 5
_REF_KIND_ORDER = {"角色": 0, "场景": 1, "道具": 2}
_QUALITY_MP = {"720p": 0.7, "1080p": 1.0, "2k": 1.5}
_SHOT_RESOLUTION_720 = {"9:16": "640x1152", "16:9": "1152x640",
                        "1:1": "864x864", "4:3": "992x736",
                        "3:4": "736x992", "21:9": "1312x576"}
_SHOT_RESOLUTION = {"9:16": "768x1376", "16:9": "1376x768",
                    "1:1": "1024x1024", "4:3": "1184x896",
                    "3:4": "896x1184", "21:9": "1568x672"}


def _style_finish(project: dict[str, Any]) -> str:
    style = style_text(project)
    rules = genre_rules(project)
    if style and rules:
        return f"{style}。{rules}"
    return style or rules or "写实电影质感，保留自然肌理与真实光影，不磨皮无塑料感"


def _subject_text(item: dict[str, Any]) -> str:
    prompt = str(item.get("prompt") or item.get("desc") or item.get("name") or "").strip()
    anchor = str(item.get("anchor") or "").strip()
    if anchor and anchor not in prompt:
        return f"{prompt}。外观锚点：{anchor}" if prompt else anchor
    return prompt or str(item.get("name") or "")


def _build_sheet_prompt(project: dict[str, Any], item: dict[str, Any],
                        mode: str) -> tuple[str, str, float]:
    """按经实战验证的专业资产板式组装提示词、画幅与像素档位。"""
    subj = _subject_text(item)
    style = _style_finish(project)
    locks = project.get("locks") or {}
    scene_ar = str(locks.get("aspect") or "16:9")
    if mode == "sheet3":
        prompt = (
            f"[主体] {subj}，真人6.5至7.5头身比例，人物本体与身上穿戴配饰，不携带不手持独立道具。\n"
            "[版式] 画面被两条竖线均分为恰好三格，从左到右依次排列：第一格正面全身、第二格侧面全身、第三格背面全身；"
            "三格同一人物、同一服装、同一光位、同一比例，头顶至鞋完整入画，端正站立无动作姿态，50mm平视无畸变。\n"
            "[光线] 中性灰纯色无缝背景，均匀柔光。\n"
            f"[风格] {style}。\n"
            "[禁止] 画面里正好三格，不要两格，不要四格，不要第五格，不要文字，不要水印，不要多余人物，不要夸张表情，不要手持道具"
        )
        return prompt, "4:3", 2.0
    if mode == "sheet4":
        prompt = (
            f"[主体] {subj}，真人6.5至7.5头身比例，人物本体与身上穿戴配饰，不携带不手持独立道具。\n"
            "[版式] 16:9横版角色四格纯图板，全图共4格横向并排，仅此4格不设独立大主图、不重复任何视角、不出现第5格："
            "第一格面部特写（全图唯一清晰脸，头部占该格高度70%以上，五官骨相与皮肤自然纹理清晰）；"
            "第二格正面全身、第三格90度侧面全身、第四格背面全身（后三格均为无脸全身立绘：头部完整入画保头身比，面部不刻画五官，头顶至鞋完整入画，端正站立无动作姿态）。\n"
            "[光线] 纯白无缝背景，均匀柔光，50mm平视无畸变。\n"
            f"[风格] {style}。\n"
            "[禁止] 画面零文字，不要角色名不要编号不要视角标签不要水印，不要第五格，不要重复正面，不要裁头不要裁脚，不要手持道具"
        )
        return prompt, "16:9", 2.0
    if mode == "master":
        prompt = (
            f"[主体] {subj}。\n"
            "[视角] 正对空间的单一平视主视角全景空镜，能同时看见全部固定陈设与空间出入口，不切墙不越界。\n"
            "[光线] 主光源方向与色温明确统一，暗部保留真实材质层次。\n"
            f"[风格] {style}。\n"
            "[禁止] 不要人物、不要人影、不要动物、不要文字、不要水印、不要多格拼图、不要俯视图、不要多个视角"
        )
        return prompt, scene_ar, 2.0
    if mode == "grid5":
        prompt = (
            "16:9横版五宫格场景拼接图，全图共5格不多不少，无黑边无留白画面填满，纯无人空镜。\n"
            f"[场景与固定锚点] {subj}。\n"
            "[五宫格布局] 左侧约2/3宽度为室内无剖面实拍高角全景（摄影机架设在真实空间内斜向下广角俯拍，严禁切开近端墙体画成齐腰矮墙或沙盘剖面），"
            "右侧约1/3宽度纵向排列4个等高小格（正面、背面、左侧、右侧），右侧四格陈设与左侧全景交叉可定位，35mm镜头透视一致。\n"
            "[光照] 五个视角统一时段光影、色调与主光源方向。\n"
            f"[风格] {style}。\n"
            "[禁止] 不要第六格，严禁出现任何人物、人影、手部、动物、文字水印或沙盘矮墙剖面"
        )
        return prompt, "16:9", 2.0
    prompt = (
        f"[主体] {subj}。\n"
        "[版式] 单件道具居中静物实拍图，45度微俯视，全画幅仅此一件物体，纯中性哑光单色背景。\n"
        "[光线] 均匀柔光，哑光真实材质纹理，无过度高光发光特效。\n"
        f"[风格] {style}。\n"
        "[禁止] 不要人物、不要人手、不要肢体或剪影、不要手持展示、不要文字水印、不要多格拼图"
    )
    return prompt, "1:1", 1.0


def _attach_seed(params: dict[str, Any], item: dict[str, Any]) -> None:
    try:
        seed = int(item.get("seed") or 0)
        if seed > 0:
            params["seed"] = seed
    except (TypeError, ValueError):
        pass


def asset_payload(project: dict[str, Any], item: dict[str, Any],
                  view: str = "") -> dict[str, Any]:
    locks = project.get("locks") or {}
    from . import studio_dialect
    template = studio_dialect.image_template(locks)
    sheet_mode = str(item.get("sheet_mode") or "").strip()
    if sheet_mode in studio_gates.SINGLE_SHEET_MODES or (sheet_mode == "single" and item.get("kind") == "道具"):
        prompt, ar, default_mp = _build_sheet_prompt(project, item, sheet_mode)
        mp = max(default_mp, _QUALITY_MP.get(str(locks.get("quality") or "1080p"), 1.0)) if sheet_mode != "single" else _QUALITY_MP.get(str(locks.get("quality") or "1080p"), 1.0)
        params: dict[str, Any] = {"aspect_ratio": ar, "megapixels": mp}
        _attach_seed(params, item)
        return {"model_id": template, "prompt": prompt, "params": params}

    subj = _subject_text(item)
    view = view or studio_gates.required_views(str(item.get("kind") or ""))[0]
    prompt = f"{subj}。{VIEW_PROMPT.get(view, '')}，同一主体跨视图保持一致。{_style_finish(project)}"
    mp = _QUALITY_MP.get(str(locks.get("quality") or "1080p"), 1.0)
    params = {"aspect_ratio": VIEW_ASPECT.get(view, locks.get("aspect")), "megapixels": mp}
    _attach_seed(params, item)
    payload: dict[str, Any] = {"model_id": template, "prompt": prompt, "params": params}
    base_view = "front" if item.get("kind") == "角色" else "wide"
    base_url = studio_gates.view_url(item, base_view)
    image_key = str(locks.get("image_model") or locks.get("model") or "")
    if view != base_view and base_url and image_key not in ("krea2", "moss"):
        payload["model_id"] = "builtin/qwen21-turbo-edit"
        payload["refs"] = {"images": [base_url]}
        payload["params"] = {"megapixels": mp}
        _attach_seed(payload["params"], item)
        payload["prompt"] = (
            "参考图中的同一个人/同一场景，保持长相发型服装与材质完全不变，"
            f"只改变视角：{VIEW_PROMPT.get(view, '')}。{prompt}")
    return payload


def shot_refs(project: dict[str, Any],
              item: dict[str, Any]) -> tuple[list[dict[str, Any]], list[str]]:
    """分镜出镜资产 → 参考图：高清总板优先（1 槽锁全貌），否则取角色脸+正、场景全景、道具单体。"""
    assets = ((project.get("stages") or {}).get("asset") or {}).get("items") or []
    picked, missing = [], []
    for name in item.get("asset_names") or []:
        name = str(name).strip()
        if not name:
            continue
        hit = studio_gates.find_asset(assets, name)
        if hit is None:
            missing.append(name)
            continue
        kind = str(hit.get("kind") or "")
        sheet_url = studio_gates.view_url(hit, "sheet") if str(hit.get("sheet_mode") or "") in studio_gates.SINGLE_SHEET_MODES else ""
        if sheet_url:
            if all(x["url"] != sheet_url for x in picked):
                picked.append({"name": str(hit.get("name")), "kind": kind,
                               "view": "sheet", "url": sheet_url})
            continue
        want = ("face", "front") if kind == "角色" else studio_gates.required_views(kind)[:1]
        got = []
        for view in want:
            url = studio_gates.view_url(hit, view)
            if url and all(x["url"] != url for x in picked):
                got.append({"name": str(hit.get("name")), "kind": kind,
                            "view": view, "url": url})
        if got:
            picked.extend(got)
        elif all(x["name"] != hit.get("name") for x in picked):
            missing.append(name)
    picked.sort(key=lambda x: (
        _REF_KIND_ORDER.get(x["kind"], 3),
        studio_gates.VIEW_PRIORITY.index(x["view"])
        if x["view"] in studio_gates.VIEW_PRIORITY else 9))
    dropped = sorted({x["name"] for x in picked[SHOT_REF_CAP:]})
    return picked[:SHOT_REF_CAP], missing + dropped


def shot_payload(project: dict[str, Any], item: dict[str, Any]) -> dict[str, Any]:
    payload, _meta = shot_payload_meta(project, item)
    return payload


def shot_payload_meta(
    project: dict[str, Any], item: dict[str, Any]
) -> tuple[dict[str, Any], dict[str, Any]]:
    from . import studio_dialect
    if not item.get("prompt"):
        _fill_board_prompts(project, [item])
    locks = project.get("locks") or {}
    model = str(locks.get("model") or "h3")
    if studio_dialect.needs_rebuild(model, str(item.get("prompt") or "")):
        item["prompt"] = studio_dialect.adapt(
            model, item, style_text(project), [])
    prompt = str(item.get("prompt") or "")
    refs, missing = shot_refs(project, item)
    if refs:
        decl = "、".join(
            f"{r['name']}（{studio_gates.VIEW_LABELS.get(r.get('view'), '')}）"
            f"=<Picture {i + 1}>" for i, r in enumerate(refs))
        prompt = f"参考图：{decl}。出镜人物长相、发型、服装与对应参考图一致。\n{prompt}"
    params: dict[str, Any] = {
        "duration_seconds": item.get("duration_s") or locks.get("shot_duration_s") or 5,
        "aspect_ratio": locks.get("aspect")}
    res_map = _SHOT_RESOLUTION_720 if locks.get("quality") == "720p" else _SHOT_RESOLUTION
    resolution = res_map.get(str(locks.get("aspect") or ""))
    if resolution:
        params["resolution"] = resolution
    payload: dict[str, Any] = {"prompt": prompt, "params": params}
    if refs:
        payload["refs"] = {"images": [r["url"] for r in refs]}
    builtin = studio_dialect.video_builtin_id(model)
    if builtin:
        payload["model_id"] = builtin
    else:
        payload["dialect"] = model
    meta = {"ref_names": [r["name"] for r in refs], "ref_missing": missing}
    return payload, meta


def task_output_url(task: dict[str, Any], kind: str) -> str:
    """从生成任务 result 里提取产物链接（资产优先图、分镜优先视频、配音优先音频）。"""
    result = task.get("result") or {}
    if kind == "dialogue":
        audios = result.get("audios") or []
        if audios:
            first = audios[0]
            return str(first.get("url") or "") if isinstance(first, dict) \
                else str(first)
    for item in result.get("items") or []:
        if isinstance(item, dict) and item.get("url"):
            return str(item["url"])
    keys = (("images", "videos", "audios") if kind == "asset"
            else ("audios", "videos", "images") if kind == "dialogue"
            else ("videos", "images", "audios"))
    for key in keys:
        urls = result.get(key) or []
        if urls:
            return str(urls[0])
    for out in result.get("outputs") or []:
        if isinstance(out, dict) and out.get("url"):
            return str(out["url"])
        if isinstance(out, str) and out:
            return out
    return ""


def apply_asset_view(item: dict[str, Any], view: str, url: str) -> None:
    """回填资产单个视图，并同步主图 image_url 与整条资产的 gen_status。"""
    item.setdefault("views", {})[view] = {"url": url, "status": "done"}
    primary = studio_gates.required_views_of(item)[0]
    main = studio_gates.view_url(item, primary)
    if main:
        item["image_url"] = main
    item["gen_status"] = ("done" if not studio_gates.missing_views(item)
                          else "running")
    item["gen_error"] = ""
