# -*- coding: utf-8 -*-
"""真实 ComfyUI 体检：模板依赖对不对、能不能真跑出一张图。

为什么要有这个脚本
------------------
单测与 e2e 里的 ComfyUI 都是假货（`tests/fake_comfy.py`）：它们保证「请求发得对」，
保证不了「这台机器上真能跑」。2026-12-01 的 Krea2 事故就是这么漏的 —— 目录里
那条模型 11-15 就退役了，前端仍然把它当默认，全套门禁绿着，用户点生成才发现
「目录里没有」。这类问题只有一条判据：**拿模板去问真的 ComfyUI**。

三档检查
--------
  离线（--matrix）：默认模型存在、每个声明了尺寸落点的工具改画幅/清晰度后
    请求和工作流输入真的会变。不需要 ComfyUI，也不占 GPU ——
    「比例改了不生效」「默认值是退役 id」都落在这一层。

  静态（默认）：GET /object_info，逐个模板核对
    · class_type 存不存在（自定义节点没装 / 改名）
    · *_name 类输入的文件名在不在候选列表里（权重被删 / 改名 / 路径变了）
    不占 GPU，几秒钟。

  真跑（--gen）：走画布那条真实链路 —— resource_spec.build_request 组参数 →
    workflows.build_workflow 打补丁 → comfy.submit 提交 → 轮询 history →
    核对产物能下载、是张图。这一步会占 GPU，几十秒到几分钟。

  效果（--effect）：同提示词/种子真跑横竖两张，核对 PNG 实际宽高比、不是纯色、
    两张确实不同。「接口 200 + 有字节」不等于用户看见了比例变化。

用法
----
    python scripts/live_comfy_check.py --matrix        # 只跑离线目录/尺寸矩阵，不需 ComfyUI
    python scripts/live_comfy_check.py                 # 静态体检（默认 4 秒左右）
    python scripts/live_comfy_check.py --all           # 连 workflows/imported 一起
    python scripts/live_comfy_check.py --gen           # 再真跑一张图
    python scripts/live_comfy_check.py --effect        # 真跑横/竖两张，验产物像素比例
    python scripts/live_comfy_check.py --effect --tool builtin/moss-t2i --timeout 600
    python scripts/live_comfy_check.py --json          # 机器可读

ComfyUI 地址取 config.COMFY_URL（默认 http://127.0.0.1:8188）。
退出码：0 全过 / 1 有问题 / 2 连不上 ComfyUI。
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import re
import struct
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

# 占位符：模板里写的是 `model-qwen21-unet-1.safetensors`，提交前才按
# `workflow_models.mapping()` 换成本机文件名。所以体检不能只看「模板里那个名字
# 在不在候选里」（它本来就不该在），要看**映射到的真实文件**在不在 ——
# 权重被删/改名时模板完全看不出来，只有这一步会红。
PLACEHOLDER_RE = re.compile(r"^\{\{")
FILE_INPUT_SUFFIX = "_name"

# 画布参数条摆不摆「比例 / 清晰度」，判据与前端 canvas-model-menu.js 的
# `SIZE_WRITES` 同源：目录声明的真实落点。两份清单不许各写一份——这里只取
# 「改变了会不会真写进工作流」这一性质，不按模型名分情况。
SIZE_KEYS = ("width", "height", "aspect_ratio", "megapixels")
SHAPE_KEYS = ("width", "height", "aspect_ratio")


def model_mapping() -> dict[str, str]:
    try:
        from app import workflow_models  # noqa: PLC0415

        return dict(workflow_models.mapping())
    except Exception:  # noqa: BLE001 - 映射读不到就只校验字面量名
        return {}


def _get(url: str, timeout: float = 30.0) -> bytes:
    request = urllib.request.Request(url, headers={"Accept": "application/json"})
    with urllib.request.urlopen(request, timeout=timeout) as response:  # noqa: S310 - 本机地址
        return response.read()


def comfy_url() -> str:
    try:
        from app import config  # noqa: PLC0415 - 只在需要时导入，--help 不该拉起整个 app

        return str(config.COMFY_URL or "").rstrip("/")
    except Exception:  # noqa: BLE001 - 配置读不到就退回默认
        return "http://127.0.0.1:8188"


def object_info(base: str, timeout: float = 30.0) -> dict:
    raw = _get(base + "/object_info", timeout=timeout)
    data = json.loads(raw.decode("utf-8"))
    if not isinstance(data, dict):
        raise ValueError("/object_info 返回的不是对象")
    return data


def templates(include_imported: bool) -> list[tuple[str, dict]]:
    """要体检的模板：canvas/ 是内置的，imported/ 是用户导入的（--all 才查）。

    只认 API 格式（顶层是节点号 → {class_type, inputs}）；UI 格式的图没有 class_type，
    交给导入链自己去校验，这里跳过。
    """
    folders = ["canvas"] + (["imported"] if include_imported else [])
    rows: list[tuple[str, dict]] = []
    for folder in folders:
        base = ROOT / "workflows" / folder
        if not base.is_dir():
            continue
        for path in sorted(base.glob("*.json")):
            if path.name.endswith(".config.json"):
                continue
            try:
                graph = json.loads(path.read_text(encoding="utf-8"))
            except Exception:  # noqa: BLE001 - 坏文件单独报，不挡别的模板
                rows.append((f"{folder}/{path.name}", {}))
                continue
            if not isinstance(graph, dict):
                continue
            if not all(isinstance(v, dict) and "class_type" in v for v in graph.values()):
                continue
            rows.append((f"{folder}/{path.name}", graph))
    return rows


def check_graph(name: str, graph: dict, info: dict, mapping: dict[str, str] | None = None) -> list[str]:
    """一个模板对着 object_info 体检，返回问题清单（空 = 能跑）。"""
    if not graph:
        return ["模板读不出来（不是合法 JSON 对象）"]
    mapping = mapping or {}
    problems: list[str] = []
    for node_id, node in graph.items():
        class_type = str(node.get("class_type") or "")
        entry = info.get(class_type)
        if not isinstance(entry, dict):
            problems.append(f"节点 {node_id}：ComfyUI 里没有 class_type `{class_type}`")
            continue
        required = ((entry.get("input") or {}).get("required") or {})
        inputs = node.get("inputs") or {}
        for field, value in inputs.items():
            if not str(field).endswith(FILE_INPUT_SUFFIX) or not isinstance(value, str):
                continue
            if not value or PLACEHOLDER_RE.match(value):
                continue
            decl = required.get(field)
            # 只有「枚举型」输入才有候选清单；字符串默认值的输入不在这套判据里
            if not (isinstance(decl, (list, tuple)) and decl and isinstance(decl[0], list)):
                continue
            candidates = decl[0]
            mapped = mapping.get(value)
            if mapped is not None:
                if mapped and mapped not in candidates:
                    problems.append(
                        f"节点 {node_id}（{class_type}）：{field} 占位符 `{value}` → "
                        f"`{mapped}`，但 ComfyUI 候选里没有这个文件")
                continue
            if value not in candidates:
                problems.append(
                    f"节点 {node_id}（{class_type}）：{field} = `{value}` 不在候选里")
    return problems


def image_models() -> list[dict]:
    """API 口径的图片模型清单（已挂 writes），不是 tests/fixtures 里的假目录。"""
    from app import gen_api  # noqa: PLC0415

    return [row for row in (gen_api.models().get("models") or [])
            if isinstance(row, dict) and row.get("kind") == "image"]


def _size_signature(composed: dict, graph: dict) -> dict:
    """「用户选的尺寸」落到请求和工作流的哪几个输入上。

    两层都要记：只改 `filled` 不改工作流 = 前端自嗨；工作流里的尺寸输入变了，
    才说明 ComfyUI 真会收到不同的画幅。
    """
    filled = composed.get("filled") or {}
    sizes = {key: filled[key] for key in SIZE_KEYS if key in filled}
    graph_sizes: dict[str, object] = {}
    for node_id, node in (graph or {}).items():
        inputs = node.get("inputs") or {}
        for key in SIZE_KEYS:
            if key in inputs:
                graph_sizes[f"{node_id}.{key}"] = inputs[key]
    return {"filled": sizes, "workflow": graph_sizes}


def probe_values(row: dict, extra: dict) -> dict:
    """矩阵探针的入参。要底图的工具补一张假底图 —— 这一步只验「落点会不会跟着变」，
    不读文件，所以文件名只要有认得出的扩展名即可（契约层会按扩展名证伪类型）。"""
    from app import resource_spec  # noqa: PLC0415

    values = {"prompt": "probe", "seed": 7}
    values.update(extra)
    if resource_spec.needs_source(row):
        values["source"] = "probe.png"
    return values


def check_catalog_matrix() -> dict:
    """离线矩阵：默认模型必须存在，声明了尺寸落点的工具必须真的会被尺寸改变。

    这是「比例改了不生效」和「默认模型是退役 id」的共同根因层：前者是 UI 写了
    一个没有落点的字段，后者是默认值不来自目录。两者都不需要 GPU 就能验。
    """
    from app import resource_spec, workflows  # noqa: PLC0415

    models = image_models()
    problems: list[str] = []
    rows: list[dict] = []
    defaults = [m for m in models if m.get("default") and m.get("enabled") is not False]
    if len(defaults) != 1:
        problems.append(f"图片工具默认项应有且只有 1 个，实际 {len(defaults)} 个")
    for row in defaults:
        tool = str(row.get("id") or "")
        try:
            composed = resource_spec.build_request(
                "image", tool, probe_values(row, {"width": 1024, "height": 576}))
        except Exception as exc:  # noqa: BLE001 - 默认项连请求都组不出，必须红
            problems.append(f"默认图片工具 {tool} 组装失败：{exc}")
            continue
        if not composed.get("body"):
            problems.append(f"默认图片工具 {tool} 没有组装出请求")

    for row in models:
        if row.get("enabled") is False:
            continue
        tool = str(row.get("id") or "")
        writes = {str(k) for k in (row.get("writes") or [])}
        shape = bool(writes & set(SHAPE_KEYS))
        item = {"tool": tool, "writes": sorted(writes & set(SIZE_KEYS)), "status": ""}
        if row.get("provider") != "comfy-local":
            item["status"] = "external"       # 外部接口走自己的协议，不走本地工作流
            rows.append(item)
            continue
        workflow = str(row.get("workflow") or "")
        if workflow.startswith("imported/") and not (ROOT / "workflows" / workflow).is_file():
            item["status"] = "unavailable"    # 用户自己导入的模板，只在有那份文件的机器上验
            item["reason"] = f"本机没有 {workflow}"
            rows.append(item)
            continue
        if not shape:
            decl = (row.get("params") or {}).get("resolution") or {}
            item["status"] = "virtual" if decl else "fixed"
            item["reason"] = "没有尺寸落点：不摆假旋钮" if not decl else "一个 resolution 值装两件事"
            rows.append(item)
            continue
        try:
            sigs = []
            for width, height in ((1024, 576), (576, 1024)):
                composed = resource_spec.build_request(
                    "image", tool, probe_values(row, {"width": width, "height": height,
                                                     "batch_size": 1}))
                graph, _meta = workflows.build_workflow(composed["body"])
                sigs.append(_size_signature(composed, graph))
            item["shape_a"] = sigs[0]["filled"]
            item["shape_b"] = sigs[1]["filled"]
            if sigs[0] == sigs[1]:
                problems.append(f"{tool}：画幅从 16:9 改成 9:16，请求/工作流没有任何变化")
            # 清晰度单独验：同画幅换长边，不能只剩一个假的档位胶囊
            if writes & {"width", "height", "megapixels"}:
                tier = []
                for long_side in (768, 1536):
                    composed = resource_spec.build_request(
                        "image", tool, probe_values(row, {
                            "width": long_side, "height": long_side // 2,
                            "batch_size": 1}))
                    graph, _meta = workflows.build_workflow(composed["body"])
                    tier.append(_size_signature(composed, graph))
                item["tier_a"] = tier[0]["filled"]
                item["tier_b"] = tier[1]["filled"]
                if tier[0] == tier[1]:
                    problems.append(f"{tool}：清晰度换档后，请求/工作流没有任何变化")
            item["status"] = "ok"
        except Exception as exc:  # noqa: BLE001 - 一个工具坏了要点名，不挡别的
            item["status"] = "error"
            item["reason"] = repr(exc)[:200]
            problems.append(f"{tool}：尺寸矩阵跑不通：{exc}")
        rows.append(item)
    return {"ok": not problems, "models": rows, "problems": problems,
            "default": [str(m.get("id") or "") for m in defaults]}


def _png_effect(blob: bytes) -> dict:
    """产物不是「字节数 > 1024」就算对：看尺寸和像素分布。"""
    info: dict = {"bytes": len(blob)}
    try:
        from PIL import Image, ImageStat  # noqa: PLC0415

        with Image.open(io.BytesIO(blob)) as image:
            image = image.convert("RGB")
            info["width"], info["height"] = image.size
            spread = ImageStat.Stat(image).stddev
            info["stddev"] = round(sum(spread) / len(spread), 2)
    except Exception as exc:  # noqa: BLE001 - PIL 不在环境里就退回 PNG 头
        try:
            w, h = struct.unpack(">II", blob[16:24])
            info.update({"width": w, "height": h, "stddev": None,
                         "detail": f"PIL 不可用，只读 PNG 头：{exc}"})
        except Exception:  # noqa: BLE001
            info["detail"] = "不是 PNG，读不出尺寸"
    return info


def run_generation(base: str, tool: str, timeout: float, values: dict | None = None,
                   save_dir: Path | None = None) -> dict:
    """真跑一张图：走画布那条链路组参数 → 提交 → 等结果 → 核对产物。"""
    from app import comfy, resource_spec, workflows  # noqa: PLC0415

    tool = tool or ""
    if not tool:
        rows = resource_spec.tools_for("image")["tools"]
        chosen = next((r for r in rows if r.get("default") and r.get("runnable")), None) \
            or next((r for r in rows if r.get("runnable")), None)
        if not chosen:
            return {"ok": False, "detail": "目录里没有可运行的图片工具"}
        tool = str(chosen.get("key") or "")
    values = values or {"prompt": "一张用于连通性测试的静物照片：白色桌面上的搪瓷杯",
                        "aspect_ratio": "16:9", "megapixels": 0.4}
    composed = resource_spec.build_request("image", tool, values)
    graph, _meta = workflows.build_workflow(composed["body"])
    prompt_id = comfy.submit(graph)
    deadline = time.time() + max(30.0, timeout)
    entry: dict | None = None
    while time.time() < deadline:
        entry = comfy.history(prompt_id)
        if entry:
            break
        time.sleep(2)
    if not entry:
        return {"ok": False, "tool": tool, "prompt_id": prompt_id,
                "detail": f"{int(timeout)} 秒内没有结果（任务可能还在排队）"}
    status = (entry.get("status") or {}).get("status_str") or ""
    if status == "error":
        messages = (entry.get("status") or {}).get("messages") or []
        return {"ok": False, "tool": tool, "prompt_id": prompt_id,
                "detail": f"ComfyUI 报错：{json.dumps(messages, ensure_ascii=False)[:400]}"}
    items = comfy.outputs_of(graph, entry)
    files = [it for it in items if it.get("kind") in ("image", "video", "audio")]
    if not files:
        return {"ok": False, "tool": tool, "prompt_id": prompt_id,
                "detail": "跑完了但没有可交付的产物（保存节点没吐文件）"}
    item = files[0]["item"]
    query = urllib.parse.urlencode({"filename": item.get("filename") or "",
                                    "subfolder": item.get("subfolder") or "",
                                    "type": item.get("type") or "output"})
    try:
        blob = _get(f"{base}/view?{query}", timeout=30)
    except Exception as exc:  # noqa: BLE001 - 下载失败就是产物不可用
        return {"ok": False, "tool": tool, "prompt_id": prompt_id,
                "detail": f"产物下载失败：{exc}", "file": item.get("filename")}
    if len(blob) < 1024:
        return {"ok": False, "tool": tool, "prompt_id": prompt_id,
                "detail": f"产物只有 {len(blob)} 字节", "file": item.get("filename")}
    result = {"ok": True, "tool": tool, "prompt_id": prompt_id,
              "file": item.get("filename"), "bytes": len(blob),
              "sha256": hashlib.sha256(blob).hexdigest()[:16],
              "filled": composed.get("filled") or {}}
    result.update(_png_effect(blob))
    if save_dir is not None:
        save_dir.mkdir(parents=True, exist_ok=True)
        suffix = f"{result.get('width', '?')}x{result.get('height', '?')}"
        target = save_dir / f"{tool.replace('/', '_')}_{suffix}_{prompt_id}.png"
        target.write_bytes(blob)
        result["saved"] = str(target)
    return result


def check_effect(base: str, tool: str, timeout: float,
                 save_dir: Path | None = None) -> dict:
    """同提示词、同种子，只换画幅真跑两次，核对**产物像素**跟着变。

    「接口 200 / 有字节」不是生成效果。这里验三件事：PNG 实际宽高比与请求一致、
    画面不是纯色（模型没塌）、两次画幅的产物确实不同（比例没被模板焊死）。
    """
    runs: list[dict] = []
    problems: list[str] = []
    cases = (("16:9", 1024, 576), ("9:16", 576, 1024))
    for label, width, height in cases:
        values = {"prompt": "静物摄影：白色桌面上的一只搪瓷杯，柔和窗光",
                  "width": width, "height": height, "seed": 20261201, "batch_size": 1}
        result = run_generation(base, tool, timeout, values, save_dir=save_dir)
        result.update({"label": label, "expected": {"width": width, "height": height}})
        run_problems: list[str] = []
        if not result.get("ok"):
            run_problems.append(f"{label} 真跑失败：{result.get('detail')}")
        else:
            actual_w, actual_h = result.get("width"), result.get("height")
            if not actual_w or not actual_h:
                run_problems.append(f"{label} 产物读不出尺寸：{result}")
            else:
                expected_ratio = width / height
                actual_ratio = actual_w / actual_h
                if abs(actual_ratio - expected_ratio) / expected_ratio > 0.12:
                    run_problems.append(
                        f"{label} 产物 {actual_w}×{actual_h}（比例 {actual_ratio:.3f}），"
                        f"请求的是 {expected_ratio:.3f}")
            spread = result.get("stddev")
            if spread is not None and float(spread) < 2:
                run_problems.append(f"{label} 产物像素标准差 {spread}，接近纯色，不像正常出图")
        result["effect_ok"] = not run_problems
        problems.extend(run_problems)
        runs.append(result)
    if len(runs) == 2 and all(item.get("ok") for item in runs) \
            and all(item.get("width") and item.get("height") for item in runs):
        if runs[0].get("sha256") == runs[1].get("sha256"):
            problems.append("两种画幅产出了同一张图，比例没生效")
        if not (runs[0]["width"] > runs[0]["height"]
                and runs[1]["height"] > runs[1]["width"]):
            problems.append("横竖画幅没有互换，比例没生效")
    return {"ok": not problems, "runs": runs, "problems": problems}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="真实 ComfyUI 体检")
    parser.add_argument("--all", action="store_true", help="连 workflows/imported 一起体检")
    parser.add_argument("--gen", action="store_true", help="再真跑一张图（占 GPU）")
    parser.add_argument("--effect", action="store_true",
                        help="真跑横/竖两张，核对产物的像素比例与差异（占 GPU）")
    parser.add_argument("--matrix", action="store_true",
                        help="只跑离线目录/尺寸矩阵，不需要 ComfyUI")
    parser.add_argument("--tool", default="", help="--gen/--effect 用哪个工具，默认取目录默认图片工具")
    parser.add_argument("--timeout", type=float, default=300.0, help="--gen/--effect 等待秒数")
    parser.add_argument("--json", action="store_true", dest="as_json")
    args = parser.parse_args(argv)

    # 目录/契约层先跑：连不上 ComfyUI 时它照样能指出「默认模型不存在」「改比例没落点」。
    matrix = check_catalog_matrix()
    if args.matrix:
        if args.as_json:
            print(json.dumps(matrix, ensure_ascii=False, indent=2))
        else:
            counts: dict[str, int] = {}
            for row in matrix["models"]:
                counts[row["status"]] = counts.get(row["status"], 0) + 1
            print(f"图片工具 {len(matrix['models'])} 条：默认 {matrix['default']}；"
                  + "、".join(f"{key}={value}" for key, value in sorted(counts.items())))
            for problem in matrix["problems"]:
                print(f"FAIL {problem}")
            print("矩阵通过。" if matrix["ok"] else f"矩阵失败 {len(matrix['problems'])} 项。")
        return 0 if matrix["ok"] else 1

    base = comfy_url()
    try:
        info = object_info(base)
    except (urllib.error.URLError, OSError, ValueError) as exc:
        message = f"连不上 ComfyUI（{base}）：{exc}"
        if args.as_json:
            print(json.dumps({"ok": False, "detail": message}, ensure_ascii=False))
        else:
            print(message)
            print("先启动 ComfyUI，或用 COMFY_URL 指到别的主机。")
        return 2

    rows = templates(args.all)
    mapping = model_mapping()
    report = {"ok": matrix["ok"], "comfy": base, "classes": len(info),
              "templates": [], "matrix": matrix, "gen": None, "effect": None}
    for name, graph in rows:
        problems = check_graph(name, graph, info, mapping)
        report["templates"].append({"name": name, "ok": not problems, "problems": problems})
        if problems:
            report["ok"] = False

    if args.gen:
        report["gen"] = run_generation(base, args.tool, args.timeout)
        report["ok"] = report["ok"] and bool(report["gen"].get("ok"))
    if args.effect:
        evidence = ROOT / "data" / "tmp" / ("live-comfy-effect-" + time.strftime("%Y%m%d-%H%M%S"))
        report["effect"] = check_effect(base, args.tool, args.timeout, save_dir=evidence)
        report["effect"]["evidence"] = str(evidence)
        report["ok"] = report["ok"] and bool(report["effect"].get("ok"))

    if args.as_json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0 if report["ok"] else 1

    print(f"ComfyUI {base} · {len(info)} 个节点 · 体检 {len(rows)} 个模板")
    counts: dict[str, int] = {}
    for row in matrix["models"]:
        counts[row["status"]] = counts.get(row["status"], 0) + 1
    print(f"MATRIX {'OK' if matrix['ok'] else 'FAIL'}  图片工具 {len(matrix['models'])} 条"
          f"（默认 {matrix['default']}）"
          + "；" + "、".join(f"{key}={value}" for key, value in sorted(counts.items())))
    for problem in matrix["problems"][:8]:
        print(f"       {problem}")
    for row in report["templates"]:
        if row["ok"]:
            print(f"OK   {row['name']}")
            continue
        print(f"FAIL {row['name']}")
        for problem in row["problems"][:8]:
            print(f"       {problem}")
        if len(row["problems"]) > 8:
            print(f"       …… 还有 {len(row['problems']) - 8} 处")
    gen = report["gen"]
    if gen:
        if gen.get("ok"):
            print(f"GEN  OK   {gen.get('tool')} → {gen.get('file')}"
                  f"（{gen.get('bytes')} 字节，{gen.get('width')}×{gen.get('height')}）")
        else:
            print(f"GEN  FAIL {gen.get('tool') or ''}：{gen.get('detail')}")
    effect = report["effect"]
    if effect:
        for run in effect["runs"]:
            expected = run.get("expected") or {}
            print(f"EFFECT {'OK' if run.get('effect_ok', run.get('ok')) else 'FAIL'} "
                  f"{run.get('label')}: "
                  f"请求 {expected.get('width')}×{expected.get('height')} → "
                  f"产物 {run.get('width')}×{run.get('height')}，像素标准差 {run.get('stddev')}")
        for problem in effect["problems"]:
            print(f"       {problem}")
        print(f"产物留档：{effect.get('evidence')}")
    failed = [r["name"] for r in report["templates"] if not r["ok"]]
    print(f"\n{len(rows) - len(failed)}/{len(rows)} 个模板可跑"
          + (f"；失败：{', '.join(failed)}" if failed else ""))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
