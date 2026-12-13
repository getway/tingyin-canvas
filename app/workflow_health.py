# -*- coding: utf-8 -*-
"""工作流可用性体检：这条工作流能不能在这台执行端跑起来、缺什么、怎么补。

三个入口共用这一份判定，不各写一套：

  - 应用库（`/api/apps?scope=all`）：列表徽标 + 详情里的「检查 / 一键修复」
  - 导入流程（`workflow_import.import_workflow`）：接进来就体检一次
  - 画布节点生成失败后：「为什么失败」直接跳到同一份报告

**不猜**：节点表与模型候选都来自执行端 `object_info`。拿不到就记
`executor_down`，绝不把「问不到」当成「全缺」——网络抖一次不该让一屏应用变红。

报告是数据不是文案：判定在这里，措辞在 `app/health_advice.py`。
缓存落 `data/workflow_health.json`（用户数据，R1 不入库）；文件或执行端变了就判过期。
"""
from __future__ import annotations

import json
import os
import pathlib
import time
import uuid
from typing import Any

from . import comfy, config, gen_catalog, health_advice as advice, host_os
from . import health_last_run
from . import node_decl, workflow_models, workflow_probe, workflows

CACHE_FILE = config.DATA_DIR / "workflow_health.json"
STALE_MS = 10 * 60 * 1000   # 时间兜底：节点包/权重可能被用户手动装上，报告不能永远停在导入那一刻


# ---------------------------------------------------------------- 缓存

def _cache_read() -> dict:
    try:
        with open(CACHE_FILE, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _cache_write(rows: dict) -> None:
    """原子写；失败只让这次结果不落盘，不影响报告本身（R2 只增不毁）。"""
    try:
        CACHE_FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp = CACHE_FILE.with_suffix(".tmp")
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(rows, handle, ensure_ascii=False)
        os.replace(tmp, CACHE_FILE)
    except (OSError, ValueError):
        pass


def _save(report: dict) -> dict:
    rows = _cache_read()
    rows[str(report.get("model_id") or "")] = report
    _cache_write(rows)
    return report


def invalidate(model_id: str = "") -> None:
    # 改过工作流、装完节点包、换过执行端后清缓存，下次进页面重新体检
    rows = {} if not model_id else _cache_read()
    if not model_id or rows.pop(str(model_id), None) is not None:
        _cache_write(rows)


# ---------------------------------------------------------------- 探测

def _stamp_of(path) -> dict:
    try:
        stat = path.stat()
        return {"mtime": int(stat.st_mtime * 1000), "size": int(stat.st_size)}
    except OSError:
        return {}


def _targets_for(model_id: str) -> list[dict]:
    """这个应用实际会跑的执行端：应用 → 渠道 → 全局默认，和派单同一条解析。

    体检的结论是「**这台机器**上缺什么权重」——缺什么取决于打哪台，所以这里不能
    用插件默认地址（那就是永远查 127.0.0.1）。返回空表示没有可用端点，调用方回落
    插件默认（老部署没配执行池时仍然检查本机）。外部 API 应用在自己的分支里处理。
    """
    try:
        from . import app_exec  # 局部导入：app_exec 依赖较多，顶层引会把导入顺序绑死
        row = gen_catalog.model(model_id) or {}
        return app_exec.target_of_keys(app_exec.resolve(row))
    except Exception:  # noqa: BLE001 - 解析不出来就当没配，体检照旧按插件默认走
        return []


def _probe(targets: list[dict] | None = None, allow_network: bool = True,
           force: bool = False) -> tuple[dict, dict]:
    """(执行端状态, 节点表)。多台时逐台试：第一台连不上就换下一台。

    与池子派单同一个口径（只在能连上的机器里挑），所以本机没开、池里还有云端那台
    时，报告说的就是云端那台缺什么，而不是一直报本机连不上。
    """
    cands = [t for t in (targets or []) if str((t or {}).get("base") or "").strip()]
    if not cands:
        try:
            cands = [{"base": comfy._current_base(), "id": ""}]
        except Exception:  # noqa: BLE001 - 取不到地址就留空，报告里会写「地址未知」
            cands = [{"base": "", "id": ""}]
    out = {"base": str(cands[0].get("base") or ""), "id": "", "error": "",
           "reachable": False, "nodes": 0, "tried": 0, "count": len(cands),
           "os": "", "os_label": ""}
    for target in cands:
        out["tried"] = int(out["tried"]) + 1
        out.update({"base": str(target.get("base") or ""),
                    "id": str(target.get("id") or ""), "error": ""})
        with comfy.target_scope(target):
            try:
                info = (comfy.object_info(force=force) if allow_network
                        else comfy.cached_info())
            except Exception as exc:  # noqa: BLE001 - 连不上是最常见的情况，不该抛
                out["error"] = str(exc)[:300]
                continue
            if not info:
                out["error"] = ("执行端没有返回节点表（可能还在启动）" if allow_network
                                else "还没读到节点表：打开应用库或执行一次生成后会补上")
                continue
            out["reachable"] = True
            out["nodes"] = len(info)
            out["os"] = _executor_os(allow_network)
            out["os_label"] = host_os.label(out["os"])
            return out, info
    return out, {}


def _executor_os(allow_network: bool) -> str:
    """命中的那台机器是什么系统：`/system_stats` 的 `system.os`，几百字节。

    探不到就留空（老版本 / 精简镜像可能没这个端点）—— 空是「平台未知」，
    文案要给三平台兼容说法，绝不拿本机平台顶替远端（R13）。
    """
    if not allow_network:
        return ""
    try:
        return host_os.of_stats(comfy.system_stats())
    except Exception:  # noqa: BLE001 - 只是拿不到平台，不影响这份报告的其它结论
        return ""


def _load_raw(name: str) -> tuple[dict, Any]:
    """读未替换占位符的原图：占位符有没有配映射，只能看原值。"""
    path = workflows.path_of(name)
    if not path.is_file():
        raise FileNotFoundError(str(path))
    with open(path, "r", encoding="utf-8") as handle:
        data = json.load(handle)
    if not isinstance(data, dict) or not data:
        raise ValueError("工作流不是 ComfyUI API 格式")
    return data, path


def _walk_nodes(graph: dict):
    for node_id, node in (graph or {}).items():
        if isinstance(node, dict) and node.get("class_type"):
            yield str(node_id), node


def _inputs_of(node: dict):
    """(输入名, 值)：autogrow 槽是嵌套 dict，展平成 `ref_images.ref_image_0`。"""
    raw = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
    for name, value in raw.items():
        nested = isinstance(value, dict) and value and all(
            isinstance(v, str) for v in value.values())
        if not nested:
            yield str(name), value
            continue
        for sub, sub_value in value.items():
            yield "%s.%s" % (name, sub), sub_value


def _models_missing(graph: dict, info: dict) -> list[dict]:
    """图里写了、执行端候选清单里没有的模型文件（带节点号与目标目录）。

    两种「没有」要分开：`fix` 非空 = 执行端**有**同名文件、只是写法不同（反斜杠 vs
    斜杠、多一层子目录），提交时会被自动对齐一次，不该让人去下载；`fix` 为空才是
    真的没这个权重。这正是「缺 1 个模型文件」却同时列出「上相近的文件」的由来。
    """
    out: list[dict] = []
    for node_id, node in _walk_nodes(graph):
        entry = info.get(str(node.get("class_type") or ""))
        if not isinstance(entry, dict):
            continue
        for name, value in _inputs_of(node):
            if not isinstance(value, str) or not workflow_probe.is_model_file(value):
                continue
            # 候选清单按「这个节点的这个输入」取（autogrow 槽取末段），
            # 不用整份节点表的文件名并集：同一个文件不同节点写法可能不一样。
            options = comfy.options_in(info, str(node.get("class_type") or ""),
                                       name.split(".")[-1])
            if not options or not any(workflow_probe.is_model_file(x) for x in options):
                continue
            if value in options:
                continue
            leaf = os.path.basename(value.replace("\\", "/")).lower()
            near = [x for x in options
                    if os.path.basename(x.replace("\\", "/")).lower() == leaf]
            # 与提交侧同一个挑法（同末段名、唯一命中才算）：挑得出来就是写法差异
            fixed = workflow_models.pick(value, options)
            out.append({"node": node_id, "class_type": str(node.get("class_type") or ""),
                        "input": name, "value": value, "near": near[:3], "fix": fixed,
                        "dir": advice.MODEL_DIRS.get(name.split(".")[-1], "")})
    return out


def _required_missing(graph: dict, info: dict) -> list[dict]:
    """节点类要求必填、图里却没有、且补不了（没有默认值、也不是空着合法的 autogrow）的输入。"""
    out: list[dict] = []
    for node_id, node in _walk_nodes(graph):
        names = {name.split(".")[0] for name, _ in _inputs_of(node)}
        entry = info.get(str(node.get("class_type") or ""))
        declared = ((entry or {}).get("input") or {}).get("required") or {}
        for name, decl in declared.items():
            if str(name) in names:
                continue
            meta = decl[1] if isinstance(decl, (list, tuple)) and len(decl) > 1 else {}
            if isinstance(meta, dict) and meta.get("default") is not None:
                continue          # 有默认值：提交前会自动补，不算问题
            if node_decl.empty_autogrow_ok(decl):
                continue          # autogrow 组 min=0：提交前补成 {}，不是缺料
            out.append({"node": node_id, "class_type": str(node.get("class_type") or ""),
                        "input": str(name)})
    return out


def _placeholders(graph: dict) -> list[dict]:
    """还是占位符、`.env` 里没配映射的模型名。

    只能用 `is_placeholder` 判（已知名 / `model-*` 约定），不能写成「不在映射表里
    就算占位符」：真实模型名在没配表的机器上也不在表里，那样每条都会误报。
    """
    table = workflow_models.mapping() or {}
    out: list[dict] = []
    for node_id, node in _walk_nodes(graph):
        for name, value in _inputs_of(node):
            if isinstance(value, str) and workflow_models.is_placeholder(value) \
                    and value not in table:
                out.append({"node": node_id, "input": name, "value": value,
                            "env": advice.PLACEHOLDER_ENV.get(value, "SIMPLE_MODEL_MAP")})
    return out


def _last_run(model_id: str) -> dict | None:
    """最近一次执行状态：实现在叶子 health_last_run（任务表登记过去）；老名字留作薄壳。"""
    return health_last_run.last_run(model_id)


# ---------------------------------------------------------------- 主入口

def check(model_id: str, *, save: bool = True, force_info: bool = False,
          allow_network: bool = True) -> dict:
    """完整体检。拿不到执行端也返回报告（只带一条 warn），不抛。"""
    mid = str(model_id or "").strip()
    row = gen_catalog.model(mid) if mid else None
    if not isinstance(row, dict):
        report = _blank(mid)
        report["items"] = [advice.unknown_model(mid)]
        return _done(report, False)

    report = _blank(mid, str(row.get("label") or mid))
    name = str(row.get("workflow") or "")
    report["workflow"] = name
    report["last_run"] = _last_run(mid)

    if str(row.get("source_kind") or "") == "external":
        report["items"] = [advice.external_ok()]
        report["executor"] = {"base": str(row.get("endpoint") or ""), "reachable": True}
        return _done(report, save)

    if not name:
        report["items"].append(advice.no_workflow())
        return _done(report, save)

    wf_path = str(config.WORKFLOW_DIR / name)
    try:
        raw, path = _load_raw(name)
        wf_path = str(path)
    except FileNotFoundError:
        report["items"].append(advice.workflow_missing(name, wf_path))
        return _done(report, save)
    except Exception as exc:  # noqa: BLE001 - 坏文件也是体检结论，不该 500
        report["items"].append(advice.workflow_broken(name, wf_path, str(exc)[:200]))
        return _done(report, save)

    # force 交进 _probe：只有真正命中的那台才需要重拉节点表，不能先对插件默认地址
    # （永远是本机）白刷一次 —— 那正是「检查只看本机」的老毛病。
    executor, info = _probe(_targets_for(mid), allow_network=allow_network,
                            force=force_info)
    report["executor"] = executor
    report["stamp"] = {**_stamp_of(path), "base": executor.get("base") or "",
                       "path": str(path)}
    report["items"].append(advice.executor_ok(executor) if executor.get("reachable")
                           else advice.executor_down(executor))
    _judge(report, raw, name, wf_path, executor, info)
    return _done(report, save)


def _judge(report: dict, raw: dict, name: str, wf_path: str, executor: dict,
           info: dict) -> None:
    """节点/模型/必填/占位符四项判定，直接往 report["items"] 里追加。"""
    if not info:
        # 执行端连不上：文件层面能说的先说，节点/模型一律不判（不猜）。
        placeholders = _placeholders(raw)
        if placeholders:
            report["items"].append(advice.placeholder_unmapped(placeholders, wf_path))
        return

    known = set(info)
    missing_nodes = sorted({str(node.get("class_type") or "") for _, node in _walk_nodes(raw)
                            if str(node.get("class_type") or "") not in known
                            and str(node.get("class_type") or "") != "Reroute"})
    if missing_nodes:
        report["items"].append(advice.node_missing(missing_nodes, executor, wf_path))

    model_rows = _models_missing(workflow_models.localize(raw), info)
    mismatch = [row for row in model_rows if row.get("fix")]
    missing_models = [row for row in model_rows if not row.get("fix")]
    if mismatch:
        # 文件在、只是写法不同：这是「能跑但要注意」，不是「去下载」
        report["items"].append(advice.model_path_mismatch(mismatch, executor, wf_path))
    if missing_models:
        report["items"].append(advice.model_missing(missing_models, executor, wf_path))

    placeholders = _placeholders(raw)
    if placeholders:
        report["items"].append(advice.placeholder_unmapped(placeholders, wf_path))

    required = _required_missing(raw, info)
    if required:
        report["items"].append(advice.required_missing(
            required, wf_path, name.startswith("imported/"), executor))

    if len(report["items"]) == 1:      # 只有 executor_ok
        report["items"].append(advice.all_ok())


def _blank(mid: str, label: str = "") -> dict:
    return {"model_id": mid, "label": label or mid, "workflow": "", "checked_at": 0,
            "ok": False, "level": "warn", "executor": {}, "counts": {"error": 0, "warn": 0},
            "items": [], "last_run": None, "stamp": {}, "stale": False}


def _done(report: dict, save: bool) -> dict:
    counts = {"error": 0, "warn": 0}
    level = "ok"
    for row in report.get("items") or []:
        lv = str(row.get("level") or "warn")
        if lv in counts:
            counts[lv] += 1
        if advice.LEVELS.get(lv, 1) > advice.LEVELS.get(level, 0):
            level = lv
    report.update(counts=counts, level=level, ok=counts["error"] == 0,
                  checked_at=int(time.time() * 1000))
    return _save(report) if save else report


# ---------------------------------------------------------------- 列表口径

def brief_all() -> dict:
    """列表用的精简状态：只读缓存，不现场探测（一屏几十个应用不能各打一次执行端）。"""
    rows = _cache_read()
    items = {mid: _brief(row) for mid, row in rows.items()
             if isinstance(row, dict) and row.get("model_id")}
    executor = next((r.get("executor") for r in rows.values()
                     if isinstance(r, dict) and r.get("executor")), {})
    return {"items": items, "executor": executor, "cached": bool(items)}


def _brief(report: dict) -> dict:
    mid = str(report.get("model_id") or "")
    stale = _is_stale(report)
    level = str(report.get("level") or "warn")
    level = "warn" if stale and level == "ok" else level
    return {"model_id": mid, "label": str(report.get("label") or mid), "level": level,
            "ok": bool(report.get("ok")) and not stale, "stale": stale,
            "counts": report.get("counts") or {"error": 0, "warn": 0},
            "checked_at": int(report.get("checked_at") or 0),
            "workflow": str(report.get("workflow") or ""), "last_run": report.get("last_run")}


def _is_stale(report: dict) -> bool:
    stamp = report.get("stamp") or {}
    if not stamp:
        return True
    name = str(report.get("workflow") or "")
    path = stamp.get("path") or (config.WORKFLOW_DIR / name if name else None)
    current = _stamp_of(pathlib.Path(path)) if path else {}
    if current and (current.get("mtime") != stamp.get("mtime")
                    or current.get("size") != stamp.get("size")):
        return True
    base = str((report.get("executor") or {}).get("base") or "")
    if base and stamp.get("base") and base != stamp.get("base"):
        return True
    return int(time.time() * 1000) - int(report.get("checked_at") or 0) > STALE_MS


# ---------------------------------------------------------------- 一键修复

def repair(model_id: str, action: str = "") -> dict:
    """只做确定安全的修复；装节点包、下权重这类给步骤，不代劳。"""
    mid = str(model_id or "").strip()
    row = gen_catalog.model(mid) or {}
    want = str(action or "fill_defaults")
    changes = (_fill_defaults(str(row.get("workflow") or ""), _targets_for(mid))
               if want == "fill_defaults"
               else ["没有这个修复动作：%s" % want])
    return {"report": check(mid, force_info=True), "changes": changes, "action": want}


def _fill_defaults(name: str, targets: list[dict] | None = None) -> list[str]:
    """补必填默认值并写回。只动导入的工作流；原文件先挪进 imported/.trash。"""
    if not name:
        return ["这条应用没有工作流文件，没什么可补的。"]
    if not name.startswith("imported/"):
        return ["内置模板不改文件：提交时会自动补上这些默认值，无需修复。"]
    try:
        raw, path = _load_raw(name)
        _executor, info = _probe(targets or [])
        filled = comfy.fill_required_defaults(raw, info or None)
    except Exception as exc:  # noqa: BLE001 - 修不了要如实说，不能让接口 500
        return ["修复失败：%s" % str(exc)[:200]]
    if not filled:
        return ["没有需要补的必填项（图里的键都在）。"]
    try:
        trash = path.parent / ".trash"
        trash.mkdir(parents=True, exist_ok=True)
        tag = "%s-%s" % (time.strftime("%Y%m%d-%H%M%S"), uuid.uuid4().hex[:4])
        os.replace(path, trash / ("%s.%s%s" % (path.stem, tag, path.suffix)))
        tmp = path.with_suffix(".tmp")
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(raw, handle, ensure_ascii=False, indent=1)
        os.replace(tmp, path)
    except OSError as exc:
        return ["写入失败（原文件已备份到 imported/.trash）：%s" % str(exc)[:200]]
    invalidate(name)
    return ["已补 %d 个必填项并写回 %s：%s" % (
        len(filled), name,
        "、".join("%s.%s=%s" % (r["node"], r["input"], r["value"]) for r in filled[:8]))]
