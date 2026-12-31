# -*- coding: utf-8 -*-
"""统一生成编排：目录 / provider 路由 / 提交（不含 HTTP，路由见 routes_gen）。

提交有两种形态，落在同一张任务表：
  1. 旧格式（画布 inline）：`{workflow_json, params, type, snapshot}`
     —— 原样交给 tasks.submit，前端一行不改也能继续出片。
  2. 新格式（窄接口）：`{model_id, prompt, params, refs, snapshot}`
     —— 按 `gen_catalog` 找到 provider：h3 → 引擎组装，模型接入登记的厂商 →
        protocol-v2 协议渲染，comfy-local → 本地工作流（需给 params 节点补丁或
        vars 标准变量）。

边界：本模块不碰 ComfyUI 与 HTTP，只做「把请求变成任务请求」的判断。
"""
from __future__ import annotations

import copy
import json
import re
import threading
import time
from functools import lru_cache
from typing import Any, Optional

from . import (anchor_overlap, comfy, config, diag, ext, gen_catalog, gen_resolutions,
               gen_semantic, gen_submit_helpers, h3_engine, http_guard, lora_inject,
               model_protocol, native_models, param_std, param_studio, prompt_refs,
               provider_store, tela_studio, tasks, vsr_guard, workflow_models, workflow_spec)
from .h3_engine import refs as h3_refs
from .h3_engine import seed as h3_seed

# 旧格式的最小特征：带了工作流名/内联图，且没有 model_id
LEGACY_KEYS = ("workflow_json", "workflow")
# 双输出模板的「输出路数」选择（不是契约变量：它裁的是整条支路，不写节点字段）
PARAM_ROUTE = "output_route"
# 目录里没声明提示词时补的最小声明：应用页据此渲染主提示词框
PROMPT_DECL = {"label": "提示词", "type": "text", "default": "",
               "hint": "主提示词，与画布/外部脚本共用顶层 prompt"}
OUTPUT_KINDS = ("image", "video", "audio")
SLOT_BUCKETS = ("images", "videos", "audios")
# v1 契约派生的素材字段（如 c_image）没有 kind=slot，只能靠节点输入名兜底
SLOT_INPUT_NAMES = {"image", "images", "file", "files", "audio", "audios",
                    "video", "videos", "src_audio", "src_image", "src_video"}


class GenError(ValueError):
    """请求不合法（参数 / 模型 / provider 状态）。路由层统一转 400。

    code 透传契约违规的机器码（bad_enum/out_of_range…），detail 给前端/测试
    按码判型，不必匹配中文文案。
    """

    def __init__(self, message: str, code: str = ""):
        super().__init__(message)
        self.code = code

    def detail(self) -> dict:
        return {"code": self.code, "message": str(self)} if self.code else {"message": str(self)}


def providers() -> dict:
    from . import external_api  # 延迟导入：外部 provider 单独注册
    rows = gen_catalog.providers()
    # 地址回显以「现在实际要打的那台」为准：插件设置里换过端口、换过机器之后，
    # config.COMFY_URL 只是进程启动时的快照。回显快照会出现「页面说 8189、
    # 实际跑在 8188」这种自相矛盾的状态，排查时最容易被它带偏。
    base = config.COMFY_URL
    try:
        from . import channel_plugins
        base = str(channel_plugins.resolve().get("base") or base)
    except Exception:  # noqa: BLE001 - 插件没装好时回落到启动快照
        base = config.COMFY_URL
    for row in rows:
        if row.get("id") == "comfy-local":
            row["base"] = base
        row.setdefault("billing", "free" if row.get("id") in ("h3", "comfy-local") else "credits")
        row.setdefault("source_kind", "builtin" if row.get("id") == "h3" else
                       ("local" if row.get("id") == "comfy-local" else "cloud"))
    # 外部 API provider 也在总清单里露面（带计费口径），key 只回显配没配
    for ext in external_api.providers():
        if not any(r.get("id") == ext.get("id") for r in rows):
            rows.append({**ext, "billing": "credits", "source_kind": "external",
                         "adapter": "external_api", "enabled": True})
    return {"providers": rows, "generation": bool(config.GENERATION_ENABLED),
            "comfy_url": base}


def video_presets() -> dict:
    """统一视频模型选择器：按用途分组、按来源分节、带默认/计费/推荐。"""
    return gen_catalog.video_presets()


def models(kind: str = "", provider: str = "", tag: str = "", detail: bool = False,
           capability: str = "", source_kind: str = "", billing: str = "",
           purpose: str = "", include_hidden: bool = False,
           canvas: bool = False) -> dict:
    from . import workflow_registry  # 延迟导入：注册表反向读 gen_catalog.models()
    promoted = workflow_registry.promoted_ids()
    rows = []
    for model in gen_catalog.models(kind=kind, provider=provider,
                                    capability=capability, source_kind=source_kind,
                                    billing=billing, purpose=purpose,
                                    include_hidden=include_hidden, on_canvas=canvas):
        if tag and tag not in (model.get("tags") or []):
            continue
        row = copy.deepcopy(model)
        row["narrow"] = _narrow_mode(row)
        # 上传条目的能力不再只有 {"imported": true}：参考槽上限与可调参数从
        # request 声明推出来，画布/应用页按同一套能力位渲染，不再分内外两等。
        req = row.get("request") or {}
        if isinstance(req, dict) and (row.get("capabilities") or {}).get("imported"):
            caps = dict(row.get("capabilities") or {})
            limits = {str(name)[:-1]: int(spec.get("max") or 0)
                      for name, spec in (req.get("refs") or {}).items()
                      if isinstance(spec, dict) and spec.get("max")}
            if limits:
                caps["limits"] = limits
            caps["exposed"] = [str(key) for key in (req.get("params") or {})]
            row["capabilities"] = caps
        # 图片 / 视频 / 音频的产物格式不同：目录先说清楚输出类型与真实素材槽，
        # 前端按声明分类渲染，不再猜槽名（猜错一个字提交必 400）。
        row["output_kind"] = _output_kind(row)
        _attach_slots(row)
        _attach_writes(row)
        # 分辨率下拉按契约能力挂：H3 展开成画幅+MP、生图展开成宽高、编辑只给 MP，
        # 没契约的老模板走 EmptyLatentImage 节点补丁；不支持的只留说明不显示控件。
        entries = (_spec_entries(str(row.get("workflow") or ""))
                   if row.get("provider") in gen_resolutions.LOCAL_PROVIDERS else None)
        # 设计器保存过的契约（带 ui 段）接管面板：开放哪些、叫什么、怎么分组由它说了算
        panel = (param_studio.model_panel(str(row.get("workflow") or ""))
                 if row.get("provider") in gen_resolutions.LOCAL_PROVIDERS else None)
        if panel:
            row["params"] = panel["params"]
            row["panel"] = panel["panel"]
        _prune_unknown_params(row, entries)
        _restore_missing_contract_params(row, entries)
        gen_resolutions.attach(row, entries)
        _attach_output_routes(row)
        _attach_duration_unit(row, entries)
        _attach_template_values(row, entries)
        # H3 / 生图老模板的目录里只写了数字参数，没写 prompt：应用页会把提示词框整个
        # 隐藏，结果 H3 提交必 400「提示词是空的」、生图一直用模板默认词。按契约或
        # 工作流里真实存在的正向文本节点补一条声明，不改模板、不改基线参数值。
        if row.get("provider") in gen_resolutions.LOCAL_PROVIDERS:
            params = row.get("params")
            if not isinstance(params, dict):
                params = {}
                row["params"] = params
            if "prompt" not in params and (
                    (entries and "prompt" in entries)
                    or (entries is None and row["output_kind"] in ("image", "video")
                        and gen_semantic.has_prompt(str(row.get("workflow") or "")))):
                params["prompt"] = dict(PROMPT_DECL)
        if detail and row.get("provider") == "h3":
            try:
                row["capabilities"] = {**row.get("capabilities", {}),
                                       **h3_engine.describe(str(row["id"]))}
            except h3_engine.EngineError:
                row["capabilities"] = row.get("capabilities") or {}
        row["promoted"] = str(row.get("id") or "") in promoted
        _attach_param_suggest(row)
        rows.append(row)
    return {"models": rows, "total": len(rows)}


def _attach_param_suggest(row: dict) -> None:
    """外部 API 型号：把 hint 里写的白名单值挂成 `suggest`（只改界面，不改提交值）。

    目录采纳（`/v1/models` 批量登记）那条路不经过 `param_std.apply()`，参数就是
    `resolution: {type:"text", hint:"如 480p / 1080p；留空用型号默认"}`：应用页
    一个空输入框、占位符「按模板默认」，画布参数卡同样只能手填。前端拿到
    `suggest` 就摆成「下拉 + 自定义…」，选得到、也还能手填；没有 `suggest` 的老
    数据行为完全不变。

    本地模板不在这里加工：它们的参数来自契约 / 参数面板，`comfy-local` 的
    `resolution` 由 `gen_resolutions.attach()` 另外挂真实像素档。
    """
    params = row.get("params")
    if not isinstance(params, dict):
        return
    if row.get("provider") in gen_resolutions.LOCAL_PROVIDERS:
        return
    for name, decl in params.items():
        if not isinstance(decl, dict):
            continue
        if decl.get("options") or decl.get("groups"):
            continue
        values = param_std.suggest_values(str(name), decl)
        if values:
            decl["suggest"] = values


def _entry_names(entries: Optional[dict]) -> set:
    """契约参数对外名：普通参数就是键名，targets 多落点参数按 group 记（键是 名#0…）。"""
    names = set(entries or {})
    for entry in (entries or {}).values():
        if isinstance(entry, dict) and entry.get("group"):
            names.add(str(entry["group"]))
    return names


def _prune_unknown_params(row: dict, entries: Optional[dict]) -> None:
    """目录声明了契约不认的参数 → 在这里摘掉并留痕。

    以前只在提交时才发现（`不支持参数 strength`），用户看到的是一个必 400 的控件；
    现在宁可少一个旋钮，也不让应用页把一个模板根本不存在的参数渲染出来。
    放行三类：`resolution`（目录统一挂的尺寸档）、`output_route`（一采/二采的输出路，
    提交时由 _local_request 单独挑出来，不参与契约校验）、纯数字节点号与 `节点.字段`
    （节点补丁写法，本来就不进契约）。

    只管 comfy-local：h3 的参数是引擎自己的（时长/画幅由 h3_engine 吃），不在契约里，
    拿契约去剪会把视频模型的面板剪空。
    AI 应用（插件/应用工厂导入的 `app` 声明、带 owner_appid 的条目）同理不管：
    它的 params 是应用自己公开的出入参（negative_prompt / lora 这类），
    由插件执行器消费，不经过 _local_request 的契约校验。
    """
    params = row.get("params")
    if str(row.get("provider") or "") != "comfy-local":
        return
    if row.get("app") or row.get("owner_appid"):
        return
    if not entries or not isinstance(params, dict):
        return
    unknown = [str(key) for key in params
               if str(key) not in ("resolution", PARAM_ROUTE)
               and not str(key).isdigit() and "." not in str(key)
               and not workflow_spec.has_public_entry(entries, str(key))]
    for key in unknown:
        params.pop(key, None)
    if unknown:
        diag.note("gen_catalog.params_drift", ValueError("契约里没有这些参数"),
                  detail=f"{row.get('id')}: {', '.join(sorted(unknown))}")


def _attach_output_routes(row: dict) -> None:
    """识别「一采直出 + 二采精修」这类双结果路，给用户一个明确的选择。

    以前两条路都执行、都出图，用户既不知道为什么一次跑出两张，也没法关掉二采。
    这里只加一个「输出」下拉；真正裁剪节点图在 workflows.build_workflow 里做。
    """
    name = str(row.get("workflow") or "")
    if not name or str(row.get("provider") or "") not in gen_resolutions.LOCAL_PROVIDERS:
        return
    try:
        from . import workflow_probe, workflows

        graph = workflows.load(name)
        routes = workflow_probe.output_routes(graph)
        options = workflow_probe.route_modes(routes)
    except Exception:  # noqa: BLE001 - 打不开模板就当作单路，不阻塞目录
        return
    _mark_mapping_unavailable(row, graph)
    row["output_routes"] = {"routes": routes, "options": options}
    if len(options) < 2:
        return
    params = row.get("params")
    if not isinstance(params, dict):
        params = {}
        row["params"] = params
    params[PARAM_ROUTE] = {
        "label": "输出", "type": "select", "group": "output", "options": options,
        "default": "both",
        "hint": "这份工作流有两路结果；选「关闭二采」会把二采及其独有节点整条裁掉，"
                "真正省下一次采样，而不只是少显示一张图",
    }


def _endpoint_mapped_placeholders() -> set:
    """所有端点映射表（通配 + 逐端点）里出现过的占位符键。

    目录标注只问「这台部署上有没有哪台机器能解这个占位符」：全局表没有、
    但某台端点表里配了，就不该把模型标成不可用（提交到那台能跑）。
    """
    try:
        from . import model_maps
        out: set = set()
        for table in (model_maps.load().get("endpoints") or {}).values():
            if isinstance(table, dict):
                out.update(str(key) for key in table)
        return out
    except Exception:  # noqa: BLE001 - 映射表坏了按「没配」处理，不拖垮目录
        return set()


def _mark_mapping_unavailable(row: dict, graph: dict) -> None:
    """占位符无映射的本地模板在目录里明确标不可用（需自备映射）。

    以前这类模板（krea2 双模板、ship=false 的双采）在应用库/画布菜单正常
    露面可选，提交 200 入队后才异步 failed。目录先说清，提交期再同步拦截
    （`_check_placeholders_sync`），两处同一判据：全局表 + 端点表都解不掉。
    """
    missing = [name for name in workflow_models.unresolved(graph)
               if name not in _endpoint_mapped_placeholders()]
    if not missing:
        return
    row["available"] = False
    row["missing_model_mapping"] = missing
    shown = "、".join(missing[:4]) + (f" 等 {len(missing)} 个" if len(missing) > 4 else "")
    row["unavailable_reason"] = (
        f"需自备模型映射：占位符 {shown} 没有映射到真实文件名"
        "（随包默认表没有，在 .env 的 SIMPLE_MODEL_MAP 或端点映射里补齐后可用）")


def _attach_duration_unit(row: dict, entries: Optional[dict]) -> None:
    """时长落点是分块数（chunks）时给声明标 unit，前端按块摆档位。

    Continuum 的 `duration_seconds` 落 `20.chunks`（1 块 = 5 秒）：前端若按
    秒摆 5/10/15 胶囊，点「15s」实际下发 15 块 = 75 秒。判据认契约落点名，
    不认模板名；每块秒数从声明文案里读，读不到按 5 秒。
    """
    entry = (entries or {}).get("duration_seconds")
    if not isinstance(entry, dict) or str(entry.get("input") or "") != "chunks":
        return
    params = row.get("params")
    decl = params.get("duration_seconds") if isinstance(params, dict) else None
    if not isinstance(decl, dict):
        return
    text = f"{decl.get('label') or ''} {decl.get('hint') or ''}"
    hit = re.search(r"每块\s*(\d+(?:\.\d+)?)\s*秒", text)
    decl["unit"] = "chunks"
    decl["chunk_seconds"] = float(hit.group(1)) if hit else 5


def _check_placeholders_sync(workflow: str, exec_targets: Any) -> None:
    """提交期同步拦占位符无映射：不再 200 入队后异步挂。

    候选执行端逐台核：池子可能派给候选里任意一台，任一台解不掉就可能
    异步失败，所以每台都要能解（全局表或该端点表）。没钉候选（全池调度 /
    默认端）时放宽到「任一端点表能解」——那时选机不在提交期定死，
    执行期 `ensure_resolved` 仍是兜底。
    """
    name = str(workflow or "").strip()
    if not name:
        return
    try:
        from . import workflows
        graph = workflows.load(name)
    except Exception:  # noqa: BLE001 - 模板读不到由既有链路报错，这里不抢
        return
    missing = workflow_models.unresolved(graph)
    if not missing:
        return
    allowances: list[set] = []
    keys = [str(k) for k in (exec_targets or []) if isinstance(k, str) and ":" in k]
    if keys:
        try:
            from . import app_exec, model_maps, url_kinds
            for target in app_exec.target_of_keys(keys):
                allowances.append(set(model_maps.table(
                    str(target.get("endpoint_id") or ""),
                    local=url_kinds.is_local_url(str(target.get("base") or "")))))
        except Exception:  # noqa: BLE001 - 候选解析失败按无端点表处理
            allowances = []
    if allowances:
        remaining = [item for item in missing
                     if not all(item in table for table in allowances)]
    else:
        mapped = _endpoint_mapped_placeholders()
        remaining = [item for item in missing if item not in mapped]
    if not remaining:
        return
    try:
        workflow_models.ensure_resolved(remaining)
    except workflow_models.MissingModelMapping as exc:
        raise GenError(f"需自备模型映射，未入队：{exc}") from exc


def _output_kind(model: dict) -> str:
    """产物类型：目录 mode 优先，其次按 kind 兜底（upscale / video-generic 等）。"""
    mode = str(model.get("mode") or "").lower()
    if mode in OUTPUT_KINDS:
        return mode
    kind = str(model.get("kind") or "").lower()
    if "video" in kind:
        return "video"
    if "audio" in kind:
        return "audio"
    return "image"


def _attach_writes(row: dict) -> None:
    """这条模板到底能写哪些画布值 —— `request.params` 的键名。

    画布上摆一颗「比例 / 清晰度 / 时长」控件，前提是它能落进工作流；
    没有落点的开关改了不生效，比不显示更糟（用户以为调过了）。
    所以能力面只认 request.params，不认 `params` 的声明：
    声明是「这个工作流有这个变量」，落点是「画布这一侧真能送到它手上」。
    """
    req = row.get("request")
    if not isinstance(req, dict):
        return
    params = req.get("params")
    if not isinstance(params, dict):
        return
    writes = sorted({str(key) for key, dst in params.items() if str(dst or "").strip()})
    if writes:
        row["writes"] = writes


def _attach_slots(row: dict) -> None:
    """本地工作流按契约补齐 inputs[bucket].slots。

    h3 由引擎按 refs 顺序组装，目录不带 slots（前端提交也不带 slot）；
    本地无契约模板 slots=[] + slot_mode=none，前端不渲染上传区，避免提交必失败。
    """
    if row.get("provider") != "comfy-local":
        return
    inputs = row.get("inputs")
    if not isinstance(inputs, dict) or not inputs:
        return
    entries = _spec_entries(str(row.get("workflow") or ""))
    for bucket in SLOT_BUCKETS:
        decl = inputs.get(bucket)
        if not isinstance(decl, dict):
            continue
        if isinstance(decl.get("slots"), list) and decl["slots"]:
            decl.setdefault("slot_mode", "declared")
            continue
        limit = int(decl.get("max") or 0)
        decl["slots"] = _contract_slots(entries, bucket, limit)
        decl["slot_mode"] = "contract" if decl["slots"] else "none"


def _contract_slots(entries: Optional[dict], bucket: str, limit: int) -> list[str]:
    """某类素材能落到哪些槽：编号槽/语义槽优先，v1 派生的 c_image 之类再兜底。"""
    if not entries:
        return []
    slots = _slot_candidates(entries, bucket)
    if not slots:
        word = bucket[:-1]      # images → image
        slots = sorted(name for name, entry in entries.items()
                       if (entry.get("kind") == "slot"
                           or str(entry.get("input") or "") in SLOT_INPUT_NAMES)
                       and word in str(name).lower())
    return slots[:limit] if limit > 0 else slots


def _narrow_mode(model: dict) -> str:
    provider = str(model.get("provider") or "")
    if provider in ("h3", "native", "tela-studio"):
        return "engine"
    # cloud 在这里的意思是「不走本地工作流的节点补丁，走统一任务通道按 provider 分派」，
    # 浏览器渠道（豆包）同样是这条路：它没有工作流文件，params 由执行器翻译成网页操作。
    if provider == "external" or str(model.get("source_kind") or "") in ("external", "browser"):
        return "cloud"
    return "params"   # 本地通用工作流：窄接口里要带 params（节点补丁）或 vars


def _provider_of(model: dict) -> dict:
    mid = str(model.get("id") or "")
    # 扩展渠道（如本机浏览器渠道）：由 `app/ext` 注册表按 provider / capability 匹配。
    ext_ch = ext.registry.channel_provider_for_model(model)
    if ext_ch is not None:
        return {"id": ext_ch.provider_id, "label": ext_ch.label, "enabled": True, "configured": True}
    # 模型接入表（protocol v2）里登记的模型：连接就是 provider，凭据在 secrets_store
    if model.get("protocol_v2") or (model.get("capabilities") or {}).get("protocol_v2"):
        from . import provider_store
        raw = provider_store.provider_of(str(model.get("provider") or ""))
        if not raw:
            raise GenError(f"模型 {mid} 的连接已不在「模型接入」里，去那一页重新登记或删掉这个模型")
        if raw.get("enabled") is False:
            raise GenError(f"连接已停用：{raw.get('label') or raw.get('id')}")
        return {"id": str(raw.get("id")), "label": str(raw.get("label") or raw.get("id")),
                "enabled": True, "configured": provider_store.has_key(raw)}
    # 外部 API 模型：provider 在 external_models.json 里注册，不走内置 provider 清单
    if str(model.get("source_kind") or "") == "external" or \
            (model.get("capabilities") or {}).get("external"):
        from . import external_api
        raw = external_api.provider_of(str(model.get("provider") or ""))
        env_name = str((raw or {}).get("auth_env") or "")
        if env_name and not __import__("os").getenv(env_name):
            raise GenError(f"外部 provider 未配置：请设置环境变量 {env_name} 后重启")
        return {"id": str(model.get("provider") or "external"), "label":
                str((raw or {}).get("label") or model.get("provider") or "外部 API"),
                "enabled": True, "configured": True}
    pid = str(model.get("provider") or "")
    provider = gen_catalog.provider_of(pid)
    if not provider:
        raise GenError(f"模型 {mid} 的 provider 不在清单里")
    if not provider.get("enabled", True):
        raise GenError(f"provider 已停用：{provider.get('label') or provider.get('id')}")
    return provider


def _adopt_refs(payload: dict) -> dict:
    """把 refs 里的「库外磁盘路径」收编进 assets/input，别等到执行器才说读不到。

    直接传桌面/剪贴板那种绝对路径时，解析器只认 /assets 与 ComfyUI 文件名，
    任务会一路走到提交才报「参考素材读不到本地文件」——放到云端更该拒绝读本机路径。
    在入口统一转一次，三条链路（本地 / 云端 / 外部）就都拿到库内引用了。
    """
    refs = payload.get("refs")
    if not isinstance(refs, dict):
        return payload
    from . import media
    adopted: dict[str, object] = {}
    buckets = ("images", "videos", "audios")
    for kind in buckets:
        rows = []
        for item in refs.get(kind) or []:
            if isinstance(item, str):
                rows.append(media.adopt_file(item))
            elif isinstance(item, dict):
                row = dict(item)
                for key in ("url", "path", "name"):
                    if isinstance(row.get(key), str) and row.get(key):
                        row[key] = media.adopt_file(row[key])
                rows.append(row)
            else:
                rows.append(item)
        adopted[kind] = rows
    # 单值素材（接续源 `context_video`、口型驱动 `drive_audio`）不是数组。
    # 早先这里只重建三个数组桶、其余键整块丢掉：窄接口带接续源提交时会一路走到
    # 契约校验才报「缺少必填参数 context_video」，看起来像模板没暴露，实际是入参
    # 在入口被吃掉了。除三个桶以外的键原样带过去，字符串同样做一次收编。
    for key, value in refs.items():
        if key in buckets or value in (None, ""):
            continue
        adopted[key] = media.adopt_file(value) if isinstance(value, str) else value
    return {**payload, "refs": adopted}


def _upstream_model(model: dict) -> str:
    """提交给厂商的模型名。

    本地目录 id 是 `<provider>/<名字>`，那是本项目的键，不是上游认的名字；直接发
    会 400「模型不存在」。优先用目录里的 `model`（provider_store 供的上游名）/
    `name`，两个都没有才从 id 里拆——拆只拆第一个斜杠，OpenRouter 那种
    `anthropic/claude-3` 的名字本身带斜杠，不能按最后一段取。
    """
    name = str(model.get("model") or model.get("name") or "").strip()
    if name:
        return name
    mid = str(model.get("id") or "")
    return mid.split("/", 1)[1] if "/" in mid else mid


def _protocol_request(model: dict, payload: dict) -> dict:
    """模型接入（protocol v2）：请求体由协议模板渲染，执行侧交给 model_protocol.run。

    与 `_external_request` 的区别只在 `provider` 这个路由标记——它决定 tasks 走哪条
    执行路径。老外部适配器读 `external_models.json`，这条读 `providers.json`。
    """
    refs = payload.get("refs") if isinstance(payload.get("refs"), dict) else {}

    def bucket_of(name: str) -> list[str]:
        rows = []
        for item in refs.get(name) or []:
            if isinstance(item, str):
                rows.append(item)
            elif isinstance(item, dict):
                value = item.get("url") or item.get("path") or item.get("name")
                if value:
                    rows.append(str(value))
        return rows

    params = payload.get("params") if isinstance(payload.get("params"), dict) else {}
    # 这条链路的提示词以前原样透传：画布面板的 `{{Mixed 1}}` / `@image#1:image.png`
    # 会**字面**发给上游，H3 系模型只认 `<Picture 1>`，参考图等于没接。本地工作流
    # 那条路（compose / h3 引擎）早就在提交前改写，这里补齐同一口径。
    # 画布的「H3 转换」开关关掉时（ref_convert=False）尊重原文，一个字都不动。
    raw_prompt = str(payload.get("prompt") or "")
    if payload.get("ref_convert") is False:
        prompt = raw_prompt
    else:
        prompt = prompt_refs.to_style(prompt_refs.normalize(raw_prompt),
                                      str(model.get("prompt_ref_style") or ""))
    return {
        "workflow_json": str(model.get("id") or ""),
        "type": "external",
        "provider": "protocol-v2",
        "provider_id": str(model.get("provider") or ""),
        "prompt": prompt,
        # `model` 与 `upstream_model` 是两个东西，别合并：
        #   model          → 本地登记 id（`ark/doubao-…`），执行侧靠它回查连接、
        #                    Key 与协议；把它换成上游名就等于把行号抹了，
        #                    `provider_store.model_of()` 查不到 → 报「模型已不在
        #                    模型接入里」（2026-12-09 用户实测踩到）。
        #   upstream_model → 上游认的型号名（`doubao-…`），只用于渲染 `{{params.model}}`。
        "params": {"model": str(model.get("id") or ""), "upstream_model": _upstream_model(model),
                   "values": params,
                   "images": bucket_of("images"),
                   # H3 系的 `<Audio n>` / 参考视频也走这几个桶；只带 images 会让
                   # 「对口型」这类模型在云端静默丢掉音频，口型对着模板默认音频跑。
                   "videos": bucket_of("videos"), "audios": bucket_of("audios")},
        "snapshot": payload.get("snapshot") if isinstance(payload.get("snapshot"), dict) else {},
        "client_id": str(payload.get("client_id") or ""),
    }


def _external_request(model: dict, payload: dict) -> dict:
    """外部 REST 模型：请求体不带工作流，由通用适配器按注册映射拼。"""
    refs = payload.get("refs") if isinstance(payload.get("refs"), dict) else {}
    images = []
    for item in refs.get("images") or []:
        if isinstance(item, str):
            images.append(item)
        elif isinstance(item, dict):
            value = item.get("url") or item.get("path") or item.get("name")
            if value:
                images.append(str(value))
    params = payload.get("params") if isinstance(payload.get("params"), dict) else {}
    return {
        "workflow_json": str(model.get("id") or ""),
        "type": "external",
        "provider": "external",
        "prompt": str(payload.get("prompt") or ""),
        "params": {"model": str(model.get("id") or ""), "values": params, "images": images},
        "snapshot": payload.get("snapshot") if isinstance(payload.get("snapshot"), dict) else {},
        "client_id": str(payload.get("client_id") or ""),
    }


def _spec_entries(workflow: str) -> Optional[dict]:
    """读契约里的参数表；没契约（或解析失败）返回 None，表示只按节点补丁走。"""
    try:
        spec = workflow_spec.load(workflow)
    except Exception:  # noqa: BLE001 - 契约缺失/损坏不该让提交打成 500，降级为无契约
        return None
    entries = spec.get("entries") or {}
    return entries or None


def _restore_missing_contract_params(row: dict, entries: Optional[dict]) -> None:
    """契约声明了但目录 params 漏了的参数 → 运行时补齐（防「假控件」的反面）。

    `_prune_unknown_params` 防的是「目录有、契约没有」——那种控件点了必 400；
    这里防相反方向：契约开放了能力（如 qwen21-edit 的 width/height），目录还没
    同步，前端就渲染不出控件，用户以为「比例没按指令执行」，其实是旋钮根本没出现。

    只补 comfy-local 且 request.params 里已写明落点的标准变量：有落点说明工作流
    真能接，不是猜的。补齐只作用于本次返回的 row，不回写 catalog —— 数据文件的
    同步由诊断日志提醒维护者，避免运行时偷偷改用户资产。
    """
    if str(row.get("provider") or "") != "comfy-local" or not entries:
        return
    if row.get("app") or row.get("owner_appid"):
        return
    params = row.get("params")
    if not isinstance(params, dict):
        params = {}
        row["params"] = params
    req = row.get("request") or {}
    req_params = req.get("params") if isinstance(req, dict) else None
    if not isinstance(req_params, dict):
        return
    added = []
    for name, at in req_params.items():
        if name in ("source", PARAM_ROUTE) or name in params:
            continue
        if str(name).isdigit() or "." in str(name):
            continue  # 节点补丁写法，不走契约变量表
        entry = workflow_spec.entry_of_public(entries, str(name))
        if entry is None:
            continue  # 契约真没有：交给 prune 那条路，这里不臆造
        # 从契约拿默认值/标签/类型（多落点取 #0 代表条目）：类型不能一律 number，
        # aspect_ratio/prompt 标成数字会让前端渲染错控件（P2 参数类型错位）
        decl = dict(entry.get("def") or {})
        label = decl.get("label") or str(name)
        kind = str(decl.get("type") or "text")
        restored: dict[str, Any] = {
            "label": label,
            "type": {"int": "number", "float": "number", "number": "number",
                     "enum": "select", "bool": "boolean"}.get(kind, "text"),
            "default": decl.get("default", entry.get("default")),
        }
        for field in ("min", "max", "step", "options", "hint", "note"):
            if decl.get(field) is not None:
                restored[field] = decl[field]
        params[str(name)] = restored
        added.append(str(name))
    if added:
        diag.note("gen_catalog.params_lag", ValueError("契约已声明但目录未同步"),
                  detail=f"{row.get('id')}: {', '.join(sorted(added))}")


@lru_cache(maxsize=64)
def _template_values(workflow: str) -> dict[tuple[str, str], Any]:
    """模板里每个节点字段的当前值，只读缓存。"""
    if not workflow:
        return {}
    try:
        from .workflows import path_of

        with open(path_of(workflow), "r", encoding="utf-8") as handle:
            data = json.load(handle) or {}
    except Exception:  # noqa: BLE001 - 模板缺失/损坏时只是拿不到预填值
        return {}
    values: dict[tuple[str, str], Any] = {}
    for node_id, node in (data.items() if isinstance(data, dict) else []):
        if not isinstance(node, dict):
            continue
        for name, value in (node.get("inputs") or {}).items():
            values[(str(node_id), str(name))] = value
    return values


def _attach_template_values(row: dict, entries: Optional[dict]) -> None:
    """把模板里各参数的真实当前值挂到声明上（只读，不参与提交）。

    seed 在目录里只有「-1 = 每次随机」，但模板本身往往写着一个固定种子。
    应用页据此把种子框预填成模板值：点一下生成就复现 ComfyUI 里那张，
    想换一张点旁边的「随机」。`default` 保持随机语义不动——它仍是后端
    在用户没填时的兜底。
    """
    params = row.get("params")
    if not entries or not isinstance(params, dict):
        return
    values = _template_values(str(row.get("workflow") or ""))
    if not values:
        return
    for name, decl in params.items():
        if not isinstance(decl, dict) or decl.get("default_overridden"):
            continue
        entry = workflow_spec.entry_of_public(entries, name) or {}
        key = (str(entry.get("node") or ""), str(entry.get("input") or ""))
        if key[0] and key[1] and key in values:
            decl["template"] = values[key]


def _label(model: dict) -> str:
    return str(model.get("label") or model.get("id") or "")


def _slot_candidates(entries: dict, bucket: str) -> list[str]:
    """某类素材能落在哪些槽：顺序 = 契约声明顺序（唯一真源在 workflow_spec）。"""
    return workflow_spec.slot_order(entries, bucket)


# 单值素材通道：`context_video`（接续源）/ `drive_audio`（驱动音频）这类契约变量
# 不是数组，报文里用同名顶层键递一份 `refs.context_video = {url}`。
# 清单从 `workflow_spec.SINGLE_SLOT_VARS` 现推，不再手抄：两处各写一份的话，新加一个
# 单值变量会变成「目录里有上传区、提交时 400 说没这个槽」。这里是**全集**（含
# input_image / first_frame 这类），编号型变量同时还能走批量桶——`setdefault` 保证
# 批量桶（按契约顺序落槽）优先，单值键只补批量桶没覆盖到的那个变量。
REF_KEYS = workflow_spec.single_vars()
# 与契约槽位共用一份定义：两处各写一份，改一处忘一处就会「目录说吃 3 张、
# 提交按 2 个槽算」这种静默错位。
SINGLE_VARS = workflow_spec.SINGLE_SLOT_VARS


def _assign_refs(entries: dict, payload: dict, variables: dict,
                 model: Optional[dict] = None) -> None:
    """refs → 契约里的素材槽（会先把 URL/路径上传到 ComfyUI input）。

    槽位清单必须和目录侧 `_contract_slots` 同源：编号槽/语义槽之外，v1 反推
    出来的 c_image 这类 custom 条目也能兜底当槽——否则目录广告 slots=['c_image']、
    提交却按 0 个算，裸 URL（不带显式 slot）的报文必挂「最多 0 条」。

    桶名两套写法都收：契约变量名（`context_video`，应用页按这个提交）和目录
    `request.refs` 的桶名（`context`，画布与脚本沿用的旧写法）。两套名字各自
    有主，靠「落点 → 契约变量」换算，别逼调用方记哪个接口用哪套。
    """
    refs = payload.get("refs") or {}
    if not isinstance(refs, dict):
        raise GenError("refs 必须是对象：{images: [], videos: [], audios: []}")
    for bucket in workflow_spec.MEDIA_BUCKETS:
        items = refs.get(bucket) or []
        if not isinstance(items, list):
            raise GenError(f"refs.{bucket} 必须是数组")
        slots = _contract_slots(entries, bucket, 0)
        for index, item in enumerate(items):
            explicit = str(item.get("slot") or "").strip() if isinstance(item, dict) else ""
            if explicit:
                if explicit not in entries:
                    raise GenError(f"契约里没有素材槽 {explicit}；可用：{', '.join(slots) or '无'}")
                slot = explicit
            else:
                if index >= len(slots):
                    raise GenError(f"{bucket} 最多 {len(slots)} 条，收到 {len(items)} 条")
                slot = slots[index]
            if slot in variables:
                continue  # 显式 vars 优先，refs 不覆盖
            raw = item if isinstance(item, str) else (
                item.get("url") or item.get("path") or item.get("name") or "")
            variables[slot] = h3_refs.to_comfy(raw, bucket[:-1])
    for key, kind in REF_KEYS.items():
        item = refs.get(key)
        if not item:
            continue
        if key not in entries:
            raise GenError(f"{kind} 槽位不可用：契约里没有 {key}")
        variables.setdefault(key, h3_refs.to_comfy(item, kind))
    _assign_named_refs(entries, refs, variables, model)


def _assign_named_refs(entries: dict, refs: dict, variables: dict,
                       model: Optional[dict]) -> None:
    """目录桶名写的单值素材（`refs.context`）→ 对应的契约变量。

    换算走一行数据：桶的 `slot` → 契约里那个变量（`900.file` → `context_video`）。
    不认识又非空的桶直接 400 并列出可用的：以前静默跳过，用户只看到「传了没生效」。
    """
    known = {*workflow_spec.MEDIA_BUCKETS, *REF_KEYS}
    row_refs = (model or {}).get("request", {}).get("refs") or {}
    for key, value in refs.items():
        name = str(key)
        if not value or name in known:
            continue
        spec = row_refs.get(name)
        slot = ""
        if isinstance(spec, dict):
            slot = str(spec.get("slot") or "")
            if not slot and isinstance(spec.get("slots"), list) and spec["slots"]:
                slot = str(spec["slots"][0])
        var = workflow_spec.var_of_slot(entries, slot)
        bucket = workflow_spec.bucket_of_var(var)
        if not (var and bucket):
            raise GenError(f"未知的素材桶：{name}；这个模型收：{', '.join(sorted(known))}")
        if var not in entries:
            continue
        # 单值通道：调用方按数组发（画布/脚本习惯）也收第 1 条，多的报错而不是静默丢
        item = value
        if isinstance(value, (list, tuple)):
            keep = max(1, int((spec or {}).get("max") or 1))
            if len([one for one in value if one]) > keep:
                raise GenError(f"refs.{name} 最多 {keep} 条，收到 {len(value)} 条")
            item = next((one for one in value if one), None)
            if item is None:
                continue
        variables.setdefault(var, h3_refs.to_comfy(item, bucket[:-1]))


def _apply_overrides(model: dict, entries: dict, variables: dict) -> None:
    """用户在接入页改过的默认值在这里生效：显式传参 > 覆盖默认值 > 模板原值。"""
    for name, decl in (model.get("params") or {}).items():
        if not isinstance(decl, dict) or not decl.get("default_overridden"):
            continue
        if workflow_spec.has_public_entry(entries, str(name)) and name not in variables:
            variables[name] = decl.get("default")


# ComfyUI 的 KSampler / KSamplerAdvanced 种子是 UINT64（object_info 里 max 为
# 18446744073709551615），但前端是 JS，超过 2^53-1 就没法精确往返。取标准变量
# `seed.max` 的同值。关键是不能套 H3 引擎的 32 位上限：模板里 919066419729659
# 这种大种子会被压成 4294967295，几个不同的种子跑出同一张图，还查不出原因。
COMFY_SEED_MAX = 9007199254740991
# 无契约 / ComfyUI 离线时的保守兜底：ComfyUI 全量节点里 100/366 个 seed 是 INT32，
# 64 位随机值在它们身上必拒单；种子空间损失可以接受，拒单不行。
SEED_FALLBACK_MAX = 2147483647


def _seed_node_max(workflow: str, node_id: str, input_name: str) -> Optional[int]:
    """落点节点在 object_info 里声明的 seed 上限；查不到（离线 / 无节点）返回 None。

    名字里的 `Seed (rgthree)` 这种带括号的节点照样能查 —— object_info 声明的 max
    就是节点自己 VALIDATE_INPUTS 认的那个数（rgthree 是 2^50，不是 UINT64）。
    """
    class_type = ""
    if node_id and workflow:
        class_type = str((_template_node(workflow, node_id) or {}).get("class_type") or "")
    if not (class_type and input_name):
        return None
    try:
        decl = comfy.input_decl(class_type, input_name) or {}
    except Exception:  # noqa: BLE001 - 离线/节点缺失时由调用方兜底
        return None
    mx = decl.get("max")
    if isinstance(mx, (int, float)) and mx >= 1:
        return int(mx)
    return None


def _seed_max_for(entries: Optional[dict], name: str, workflow: str = "") -> int:
    """查 seed 落点节点的真实上限；查不到就保守用 32 位。

    「上限用 64 位」对 KSampler 成立，但不是所有节点都是 64 位：
    LongCatVoiceCloneTTS 等 100 个节点的 seed max=2147483647（INT32），
    随机出 40 亿会直接被 ComfyUI 校验拒单（验收实测：audio/longcat-voice
    随机种子 4070942552 → "Value 4070942552 bigger than max of 214748364"）。
    这里按契约条目的 node/input 反查 object_info 拿真实 max，拿不到
    （ComfyUI 离线 / 无契约）就退 32 位——宁可种子空间小一点，不能必拒单。
    """
    entry = (entries or {}).get(name) or {}
    declared = _seed_node_max(workflow, str(entry.get("node") or ""),
                              str(entry.get("input") or ""))
    return declared if declared else SEED_FALLBACK_MAX


def _template_node(wf_name: str, node_id: str) -> Optional[dict]:
    """读模板里单个节点定义（不走缓存，调用方量小）。"""
    try:
        from .workflows import path_of
        with open(path_of(wf_name), "r", encoding="utf-8") as handle:
            data = json.load(handle) or {}
        return data.get(str(node_id)) if isinstance(data, dict) else None
    except Exception:  # noqa: BLE001
        return None


def _resolve_seeds(variables: dict, node_patch: dict,
                   entries: Optional[dict] = None,
                   workflow: str = "") -> None:
    """种子 -1/0/空 = 随机，落成正随机数（与 H3 引擎同一套约定）。

    不落的话 -1 会原样写进工作流，ComfyUI 的 KSampler 校验 min=0 直接拒单。
    显式正数保持原值；节点补丁里以 seed / noise_seed 结尾的输入同样处理。
    随机上限按落点节点的真实声明走（KSampler 64 位、LongCat 等节点 32 位），
    查不到才退 32 位保守值——按「统一 64 位」随机在 INT32 节点上必拒单。

    ★ 节点补丁这条路以前一律按 2^53-1 随机，没查落点节点 —— 实测
    `Seed (rgthree)` 声明 max=2^50，随机出 7790424715767206 被判
    "Value ... bigger than max of 1125899906842624"，整个任务拒单。
    现在同样先按 `节点号.输入名` 反查 object_info 拿真实上限。
    """
    for name, value in list(variables.items()):
        if name == "seed":
            # 节点声明可能是 UINT64（2^64-1），但校验上限是 2^53-1（JS 安全整数）。
            # 取较小者：INT32 节点仍按声明上限，UINT64 节点收敛到 COMFY_SEED_MAX，
            # 否则默认 seed=-1 随机化后必被 out_of_range 拒单。
            declared = _seed_max_for(entries, name, workflow) if workflow else COMFY_SEED_MAX
            maximum = min(declared, COMFY_SEED_MAX)
            variables[name] = h3_seed.resolve(value, maximum=maximum)
    for key, value in list(node_patch.items()):
        parts = str(key).split(".")
        leaf = parts[-1]
        if leaf not in ("seed", "noise_seed"):
            continue
        declared = _seed_node_max(workflow, parts[0], leaf) if len(parts) > 1 else None
        if h3_seed.fixed(value):
            # 用户写死的种子只受落点节点上限约束，不额外压成 32 位 —— 那是他挑的数。
            maximum = min(declared or COMFY_SEED_MAX, COMFY_SEED_MAX)
        else:
            # 随机：不知道落点上限就按 32 位取，别造一个必被拒单的大数。
            maximum = min(declared or SEED_FALLBACK_MAX, COMFY_SEED_MAX)
        node_patch[key] = h3_seed.resolve(value, maximum=maximum)


def _loras_of(payload: dict, model: dict) -> list[dict]:
    """本次要挂的自定义 LoRA（最多 3 条）。

    两个来源：画布 / 应用页的新字段 `loras`（`[{name, strength}]`），以及老应用把
    LoRA 当普通参数用的 `params.lora`（单选、无强度）。两处归一成同一份结构，
    真正插进工作流的动作只在 `workflows.build_workflow` 里做一次 —— 落点属于
    执行层，不该在这里再算一遍。
    """
    out: list[dict] = []
    raw = payload.get("loras")
    if isinstance(raw, list):
        for item in raw:
            if isinstance(item, dict):
                name = str(item.get("name") or item.get("lora")
                           or item.get("lora_name") or "").strip()
                strength = item.get("strength")
            else:
                name, strength = str(item or "").strip(), None
            if not name:
                continue
            row: dict = {"name": name}
            if strength not in (None, ""):
                row["strength"] = strength
            # 模板自带 LoRA 的强度行带 node（只调已有节点、不追加新权重），
            # clip_strength 是双强度模板的 clip 侧。窄接口归一时丢掉这两键，
            # 执行层就会把「调自带强度」误当「再挂一条」追加/同名跳过，
            # 用户改的强度静默不生效（与 lora_inject.collect 同口径保留）。
            if isinstance(item, dict):
                if str(item.get("node") or "").strip():
                    row["node"] = str(item["node"]).strip()
                if item.get("clip_strength") not in (None, ""):
                    row["clip_strength"] = item["clip_strength"]
            out.append(row)
    if not out:
        params = payload.get("params")
        picked = str((params or {}).get("lora") or "").strip() if isinstance(params, dict) else ""
        if picked:
            out.append({"name": picked})
    # 不在这里截断到 MAX_LORAS：静默丢第 4、5 条会让用户以为全挂上了（渲染完才发现
    # 打斗动作没出来）。真正的上限在 `lora_inject.collect`，那里会 400 说清超了几个。
    return out


DURATION_REMEDY = ("时长只要求不小于 1 秒，不设上限（帧数由 H3 按 17k+5 网格自动对齐）")


def _is_template_value(workflow: str, entry: dict, defn: dict, value: Any) -> bool:
    try:
        body = json.loads(workflow_spec.path_of(workflow).read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001 - 读不到模板就按非法处理，不放行
        return False
    return workflow_spec.unchanged_value(body, entry, defn, value)


def _prompt_values(entries: dict, variables: dict,
                   node_patch: Optional[dict],
                   prompt_text: Optional[str]) -> tuple[list, bool]:
    """这次提交的提示词候选值 + 「到底给没给过提示词」。

    提示词在不同提交形状里住在不同字段，校验必须全认，只认一处就会误杀
    （2026-12-22 全流程 P0：视频/音频点生成报「提示词不能为空」）：

    * 窄接口 ``/api/gen/tasks``：顶层 ``prompt`` → ``vars.prompt``；
    * 画布旧契约 ``/api/canvas-comfy-tasks``：compose 把提示词写进节点补丁
      ``params[<节点号>][<输入名>]``（落点由契约 prompt entry 声明，如
      ``138.value`` / 音频 ``4.target_text``），顶层 ``prompt`` 与
      ``filled.prompt`` 是同一份的回执，``vars`` 里通常没有 prompt。
    """
    values: list = []
    given = prompt_text is not None
    if prompt_text is not None:
        values.append(prompt_text)
    if "prompt" in variables:
        given = True
        values.append(variables.get("prompt"))
    entry = entries.get("prompt") if isinstance(entries, dict) else None
    if isinstance(entry, dict) and isinstance(node_patch, dict):
        node, field = str(entry.get("node") or ""), str(entry.get("input") or "")
        if node and field:
            bucket = node_patch.get(node)
            if isinstance(bucket, dict) and field in bucket:
                given = True
                values.append(bucket[field])
            dotted = f"{node}.{field}"
            if dotted in node_patch:
                given = True
                values.append(node_patch[dotted])
    return values, given


def _validate_sync(model: dict, entries: Optional[dict], variables: dict,
                   node_patch: Optional[dict] = None,
                   prompt_given: bool = False, workflow: str = "",
                   prompt_text: Optional[str] = None) -> None:
    """提交时同步校验参数，非法直接 400 不入队。

    以前超限/非法值（duration 20、megapixels 10、seed -2、空提示词）一律
    200 queued，用户等任务异步失败才知道（2026-12-22 全功能测试反馈 1/P1-3）。
    校验口径两层：契约 entry 的类型/范围/枚举 + 目录 params 声明的 min/max
    （megapixels 的模板上限 4.2 只写在目录里，标准变量表是 16）。
    """
    if entries:
        for name, value in variables.items():
            entry = workflow_spec.entry_of_public(entries, str(name))
            if entry is None or value in (None, ""):
                continue
            defn = dict(entry.get("def") or {})
            defn["id"] = str(name)
            try:
                workflow_spec.coerce(defn, value)
            except workflow_spec.SpecError as exc:
                # 模板原值放行（与 _resolve_vars 同口径）：遗留枚举值原样递回
                # 不是用户新输入，拒掉等于让模板自己跑不起来
                if workflow and _is_template_value(workflow, entry, defn, value):
                    continue
                msg = str(exc)
                if str(name) == "duration_seconds":
                    msg = f"{msg}。{DURATION_REMEDY}"
                raise GenError(msg, code=getattr(exc, "code", "")) from exc
        if "prompt" in entries:
            # 任一通道带了真提示词就放行（旧契约的提示词在 params 节点补丁 /
            # 顶层 prompt，不在 vars.prompt）；所有通道都空、且确实给过
            # 提示词字段，才拦。没给过（应用式一键运行吃模板原值）不拦。
            values, given = _prompt_values(entries, variables, node_patch,
                                           prompt_text)
            if (given or prompt_given) and not any(
                    str(value or "").strip() for value in values):
                raise GenError("提示词不能为空：填一句画面描述再提交")
    # 目录声明层：只查数值范围，seed 的 -1 是随机哨兵不算越界
    decls = model.get("params") if isinstance(model.get("params"), dict) else {}
    for name, value in variables.items():
        decl = decls.get(str(name))
        if not isinstance(decl, dict) or isinstance(value, bool):
            continue
        try:
            num = float(value)
        except (TypeError, ValueError):
            continue
        if str(name) == "seed" and num == -1:
            continue
        lo, hi = decl.get("min"), decl.get("max")
        label = str(decl.get("label") or name)
        if isinstance(lo, (int, float)) and num < lo:
            raise GenError(f"{label}（{name}）不能小于 {lo:g}，收到 {num:g}")
        if isinstance(hi, (int, float)) and num > hi:
            msg = f"{label}（{name}）不能大于 {hi:g}，收到 {num:g}"
            if str(name) == "duration_seconds":
                msg = f"{msg}。{DURATION_REMEDY}"
            raise GenError(msg)
    for key, value in (node_patch or {}).items():
        leaf = str(key).split(".")[-1]
        if leaf in ("seed", "noise_seed"):
            try:
                num = float(value)
            except (TypeError, ValueError):
                raise GenError(f"种子（{key}）必须是数字，收到 {value!r}")
            if num < -1:
                raise GenError(f"种子（{key}）不能小于 -1（-1 = 随机），收到 {num:g}")


def _local_request(model: dict, payload: dict) -> dict:
    """本地通用工作流：公共参数名走 vars，节点号走 params，素材走 refs。

    契约是唯一依据：参数名不在契约里就报错并列出可用项，不做"猜节点号"这种静默错位。
    """
    workflow = str(model.get("workflow") or "")
    entries = _spec_entries(workflow)
    raw_params = payload.get("params") if isinstance(payload.get("params"), dict) else {}
    # 输出路数不是契约变量，不能进 params（会被当成未知参数 400）：单独走 request 字段
    route_mode = str(raw_params.get(PARAM_ROUTE) or "").strip()
    params = {key: value for key, value in raw_params.items()
              if key not in (PARAM_ROUTE, "lora")}
    variables = dict(payload.get("vars")) if isinstance(payload.get("vars"), dict) else {}
    node_patch: dict = {}

    if entries is None:
        # 无契约老模板：把 prompt/seed/steps 这类语义名按工作流里真实存在的节点
        # 与连线翻译成节点补丁。以前直接塞进 params，ComfyUI 找不到这些"节点号"
        # 就静默忽略，任务照样报成功，参数其实一个都没生效。
        try:
            node_patch = gen_semantic.expand(workflow, params,
                                             str(payload.get("prompt") or ""))
        except gen_semantic.SemanticError as exc:
            raise GenError(str(exc)) from exc
    else:
        node_patch = gen_submit_helpers.bind_local_params(
            _label(model), entries, params, variables, payload, _GENERIC_PARAM_KEYS, GenError)
        _assign_refs(entries, payload, variables, model)
        _apply_overrides(model, entries, variables)

    if not variables and not node_patch and entries is None:
        # 没契约的本地工作流才要求显式参数（不然就是盲跑一份未知模板）。
        # 有契约的导入模型允许零参数：应用式一键运行，全部按模板原值。
        raise GenError(
            f"{_label(model)} 需要参数：params（节点补丁）或 vars；"
            "本地通用工作流的窄接口不做节点号猜测"
        )
    # 提示词里的参考图写法按目标模型收口：画布统一写 `<Picture N>`（H3 口径），
    # 但 Qwen-Image-Edit 系只认 `<imageN>`（目录条目用 prompt_ref_style 声明）。
    # 不转的话三个标签会被当成正文编码，三张参考图的指向全部失效——
    # 用户看到的是「明明连了三张图，出来却是三个陌生人」。
    style = str(model.get("prompt_ref_style") or "")
    if style and isinstance(variables.get("prompt"), str) and variables["prompt"]:
        variables["prompt"] = prompt_refs.to_style(variables["prompt"], style)
    # 同步校验在种子随机化之前：seed=-2 这类非法值不能被随机化洗白
    _validate_sync(model, entries, variables, node_patch,
                   prompt_given="prompt" in payload, workflow=workflow,
                   prompt_text=(str(payload.get("prompt") or "")
                                if "prompt" in payload else None))
    try:
        vsr_guard.check(variables, model=model, workflow=workflow)
    except vsr_guard.VsrTooBig as exc:
        raise GenError(str(exc)) from exc
    _resolve_seeds(variables, node_patch, entries=entries, workflow=workflow)
    loras = _loras_of(payload, model)
    return {
        "workflow_json": workflow,
        "params": node_patch,
        "vars": variables,
        "loras": loras,
        "type": str(payload.get("type") or "comfy"),
        "prompt": str(payload.get("prompt") or ""),
        "model_id": str(model.get("id") or ""),
        "provider": str(model.get("provider") or ""),
        "snapshot": payload.get("snapshot") if isinstance(payload.get("snapshot"), dict) else {},
        "client_id": str(payload.get("client_id") or ""),
        "output_route": route_mode if route_mode in ("both", "primary", "early") else "",
    }


def _ui_options(params: dict) -> dict:
    """留一份「用户点选时」的原始选项，不掺后端展开后的契约变量。

    `resolution='1344x768'` 提交时会被展开成 width/height，`output_route` 更是
    从 params 里摘出去走顶层字段；只留 request.params 的话，画布事后只能看到
    一堆像素数字，看不到当时选的比例/档位/是否关闭二采。
    """
    out: dict = {}
    for key, value in (params or {}).items():
        name = str(key)
        if len(out) >= 40:
            break
        if value is None or isinstance(value, (str, int, float, bool)):
            out[name] = value
        elif isinstance(value, dict):
            # 旧格式按节点号补丁：{"115": {"aspect_ratio": "16:9"}}
            for sub, leaf in list(value.items())[:8]:
                if leaf is None or isinstance(leaf, (str, int, float, bool)):
                    out[f"{name}.{sub}"] = leaf
    return out


def _normalize_prompt(payload: dict) -> dict:
    """提示词统一走顶层 prompt（H3 引擎与 _local_request 只认顶层）。

    早期模型应用页把提示词塞在 `params.prompt`：H3 引擎忽略它 → 400「提示词是空的」；
    无契约本地模板把它当节点补丁名 → 静默忽略。做一次兼容归一化，外部脚本与已缓存
    的旧页面不用改也能跑对。
    """
    params = payload.get("params")
    if not isinstance(params, dict):
        return payload
    inner = str(params.get("prompt") or "").strip()
    outer = str(payload.get("prompt") or "").strip()
    out = payload
    if "prompt" in params:
        out = {**out, "params": {k: v for k, v in params.items() if k != "prompt"}}
    if inner and not outer:
        out = {**out, "prompt": inner}
    return out


PRICE_BASIS_TEXT = {"fixed": "固定价目", "rate": "按单价 × 时长",
                    "history": "按同类已结算任务", "quote": "上游对本次请求的报价"}
PRICE_CONF_TEXT = {"exact": "精确", "high": "高", "medium": "中", "low": "低"}


def _money_text(amount: Any, currency: Any) -> str:
    """金额一行字：货币按 2 位小数（小于 0.01 才留 4 位），无币种就原样保留精度。

    厂商报价常见 `2.1335`、`0.105` 这种「上游的精确值」，直接打 6 位小数
    在界面上一行挤满数字，反而看不清量级。
    """
    try:
        num = float(amount)
    except (TypeError, ValueError):
        return ""
    code = http_guard.currency_code(currency)
    sym = http_guard.CURRENCY_SYMBOLS.get(code, (code + " " if code else ""))
    if code:
        body = f"{num:.2f}" if abs(num) >= 0.01 else f"{num:.4f}".rstrip("0").rstrip(".")
        return sym + (body or "0")
    return f"{num:.6f}".rstrip("0").rstrip(".") or "0"


def _price_note(hit: dict[str, Any]) -> str:
    """把报价的可信度翻成一句人话。区间只在厂商给了 low/high 时出现。"""
    basis = PRICE_BASIS_TEXT.get(str(hit.get("basis") or ""), "")
    conf = PRICE_CONF_TEXT.get(str(hit.get("confidence") or ""), "")
    parts = ["厂商报价接口"]
    if basis:
        parts.append(basis)
    if conf:
        parts.append("置信 " + conf)
    low, high = hit.get("low"), hit.get("high")
    if low is not None and high is not None and high != hit.get("amount"):
        parts.append("区间 " + _money_text(low, hit.get("currency"))
                     + "–" + _money_text(high, hit.get("currency")))
    return " · ".join(parts)


def _vendor_estimate(model: dict[str, Any], model_id: str,
                     payload: dict[str, Any], params: dict[str, Any]) -> Optional[dict]:
    """向厂商的报价端点问一次价。返回 None 表示这条链路没有报价能力。

    只有**型号协议里声明了 `price`** 才会联网：问价接口本身免费（不建任务、
    不预扣），所以「点一下预估就扣钱」不会发生——这也是它能进预估值的前提。
    """
    if not model.get("protocol_v2"):
        return None
    row = provider_store.model_of(model_id)
    if not row or not isinstance((row.get("protocol") or {}).get("price"), dict):
        return None
    provider = provider_store.provider_of(str(row.get("provider") or ""))
    if not provider:
        return None
    ctx = {"prompt": str(payload.get("prompt") or ""),
           "params": params,
           "refs": payload.get("refs") if isinstance(payload.get("refs"), dict) else {}}
    try:
        hit = model_protocol.price(provider, row, ctx, provider_store.key_of(provider))
    except model_protocol.ProtocolError as exc:
        # 问价失败不等于不能生成：如实说原因，别把预估变成一道闸
        return {"ok": True, "model_id": model_id, "available": False,
                "estimate": None,
                # 还没写提示词时被拒是最常见的一种：说「填提示词后报价」，
                # 比甩一句「无法预报价」有用（这个型号的报价确实要 prompt）
                "text": "填提示词后报价" if not str(payload.get("prompt") or "").strip()
                        else "无法预报价",
                "reason": str(exc)}
    if not hit.get("available"):
        return {"ok": True, "model_id": model_id, "available": False, "estimate": None,
                "text": "完成后结算",
                "reason": ("厂商这个型号不提供事前报价：金额要等任务跑完才结算"
                           "（拿不到预估时上游自己不报数，不是我们没查）")}
    est = {"amount": hit.get("amount"), "currency": hit.get("currency") or "",
           "source": "vendor", "basis": str(hit.get("basis") or "vendor"),
           "confidence": str(hit.get("confidence") or ""), "note": _price_note(hit)}
    if hit.get("low") is not None or hit.get("high") is not None:
        est["range"] = {"low": hit.get("low"), "high": hit.get("high")}
    est["text"] = _money_text(est["amount"], est["currency"])
    return {"ok": True, "model_id": model_id, "available": True, "estimate": est,
            "text": "≈ " + est["text"], "reason": ""}


def estimate(payload: Optional[dict] = None) -> dict:
    """试算一次：厂商声明了报价接口就问一次（免费），否则按插件声明的规则离线算。

    入参：`{model_id, params}`；`prompt` / `refs` 只影响厂商侧校验（有的型号
    要求提示词长度或参考图才报价），不参与本地规则计价。
    出参统一为 `{ok, model_id, available, estimate, text, reason}`：
    `available=false` 时 `text` 是给人看的那句话（「完成后结算」/「无法预报价」），
    绝不用 0 冒充免费。
    """
    payload = payload or {}
    model_id = str(payload.get("model_id") or "").strip()
    if not model_id:
        raise GenError("缺少 model_id")
    model = gen_catalog.model(model_id)
    if not model:
        raise GenError(f"未知的模型：{model_id}（见 /api/gen/models）")
    if model.get("enabled") is False:
        raise GenError(f"模型 {model.get('label') or model_id} 已停用，不做预估")
    params = payload.get("params") if isinstance(payload.get("params"), dict) else {}
    vendor = _vendor_estimate(model, model_id, payload, params)
    if vendor is not None:
        return vendor
    allowed = set((model.get("params") or {}).keys())
    hit = http_guard.evaluate_cost(model.get("cost_estimate"), params, allowed)
    if not hit:
        return {"ok": True, "model_id": model_id, "available": False,
                "estimate": None, "text": "厂商未提供预估",
                "reason": "这条模型没有声明计价规则，也没有报价接口"}
    return {"ok": True, "model_id": model_id, "available": True, "estimate": hit,
            "text": "≈ " + (hit.get("text") or ""), "reason": ""}


def _patch_value(patch: dict, entry: Optional[dict]) -> Any:
    """节点补丁里某个契约落点的值（嵌套 `{node:{input:v}}` 与点分键两种写法）。"""
    if not isinstance(entry, dict):
        return None
    node, field = str(entry.get("node") or ""), str(entry.get("input") or "")
    if not node or not field:
        return None
    bucket = patch.get(node)
    if isinstance(bucket, dict) and bucket.get(field) not in (None, ""):
        return bucket[field]
    return patch.get(f"{node}.{field}")


def _legacy_guard(template: str, workflow: str, entries: Optional[dict],
                  variables: dict, patch: dict, filled: dict) -> None:
    """旧契约（画布 compose→legacy）与窄接口同一套守卫：停用拒绝 + 显存预检。

    以前 legacy 分支只查 vars：目录 `enabled=false` 的模板照样能 compose
    提交；视频超分的源文件在 params 节点补丁里、vars 只有倍数，显存守卫
    估不到源尺寸直接放行（2026-12-23 节点全模型测试 B2）。这里按契约
    落点把源文件/倍数/分块批从补丁里捞回来再查，口径与窄接口一致。
    """
    model = gen_catalog.by_workflow(workflow) if workflow else None
    if model is None and template:
        model = gen_catalog.model(template)
    if model is not None and model.get("enabled") is False:
        raise GenError(
            f"模型 {model.get('label') or model.get('id')} 已停用："
            "去「模型接入」页重新开启后再用")
    guard_vars = dict(variables)
    for name in ("source_video", "c_scale_factor", "c_tiles_batch_size"):
        if guard_vars.get(name) in (None, "") and entries:
            value = _patch_value(
                patch, workflow_spec.entry_of_public(entries, name))
            if value not in (None, ""):
                guard_vars[name] = value
    if guard_vars.get("source_video") in (None, "") and filled.get("source"):
        guard_vars["source_video"] = filled["source"]
    factor = str(guard_vars.get("c_scale_factor") or "")
    if factor and factor not in ("2", "4"):
        # 补丁里的倍数已是节点枚举（2x / 2.25x / 4x / 4.0），折回对外档位
        guard_vars["c_scale_factor"] = "2" if factor.startswith("2") else "4"
    try:
        vsr_guard.check(guard_vars, model=model, workflow=workflow)
    except vsr_guard.VsrTooBig as exc:
        raise GenError(str(exc)) from exc
    # 守卫把分块批降到 1 时写回补丁，与窄接口改 vars 同效
    if guard_vars.get("c_tiles_batch_size") == 1 and entries:
        entry = workflow_spec.entry_of_public(entries, "c_tiles_batch_size")
        if entry and _patch_value(patch, entry) not in (None, "", 1, "1"):
            node, field = str(entry.get("node")), str(entry.get("input"))
            bucket = patch.get(node)
            if isinstance(bucket, dict):
                bucket[field] = 1
            if f"{node}.{field}" in patch:
                patch[f"{node}.{field}"] = 1


# ---- 顶层参数收编（2026-12-25 助手实测：参数写在顶层被静默吞掉）----
# 窄接口的生成参数只认 params/vars。模型（尤其 function calling）很容易把
# aspect_ratio/megapixels/seed 写成顶层键——以前这里不认也不报错，任务照建、
# 产物按模板默认出（要求 16:9/0.5MP 出来竖版），用户和模型都以为生效了。
# 口径：顶层键是该模型声明/契约里的参数 → 收编进 params；是通用参数词表
# 里但该模型不支持 → 明确 400 列可用参数；其余未知顶层键保持兼容放行
# （channel_id 等协议字段、客户端自带元数据不能误杀）。
_TOP_LEVEL_KEYS = frozenset({
    "model_id", "prompt", "params", "vars", "refs", "snapshot", "client_id",
    "type", "workflow", "workflow_json", "channel_id", "channel_node",
    "idempotency_key", "filled", "loras", "mute_audio", "ui_options",
    "exec_targets", "root_plugin", "output_route", "provider",
})
_GENERIC_PARAM_KEYS = frozenset({
    "aspect_ratio", "megapixels", "seed", "duration", "duration_seconds",
    "width", "height", "steps", "cfg", "cfg_scale", "negative_prompt",
    "batch", "batch_size", "fps", "sampler", "scheduler", "denoise",
    "resolution", "lora", "text", "voice", "speed", "temperature",
})


def _declared_param_names(model: dict) -> set[str]:
    names = {str(k) for k in (model.get("params") or {})}
    workflow = str(model.get("workflow") or "")
    entries = _spec_entries(workflow) if workflow else None
    if entries:
        names.update(workflow_spec.public_entries(entries))
    return names


def _hoist_top_level_params(model: dict, payload: dict) -> dict:
    """顶层误写的生成参数收编进 params；不支持的通用参数名直接报错。"""
    declared = _declared_param_names(model)
    params = dict(payload.get("params")) if isinstance(payload.get("params"), dict) else {}
    changed = False
    for key, value in list(payload.items()):
        name = str(key)
        if name in _TOP_LEVEL_KEYS or value is None:
            continue
        if name in declared or name in ("resolution", PARAM_ROUTE, "lora"):
            if name in params and params[name] != value:
                raise GenError(
                    f"参数 {name} 在顶层和 params 里各写了一份且不一致"
                    f"（顶层 {value!r} / params {params[name]!r}）：只保留 params 里那份")
            if name not in params:
                params[name] = value
                changed = True
        elif name in _GENERIC_PARAM_KEYS:
            raise GenError(
                f"{_label(model)} 不支持参数 {name}（生成参数要写进 params 对象）；"
                f"可用：{', '.join(sorted(declared)) or '（见 models_list 详情）'}")
    return {**payload, "params": params} if changed else payload


# ---- 幂等提交（2026-12-25 助手实测：带 refs 同步上传 78–102s，桥先超时，
# 模型只看到失败便重试 → 同一任务可能建两条重复生成）----
# 带 idempotency_key 的提交先登记再执行（登记点在上传参考素材之前）：
# 同 key 并发/重试只等第一条的结果并回同一 task_id，不再重复建任务。
# 失败不留档（没建任务，修好参数/瞬时故障后同 key 可重提）；成功留档
# 15 分钟挡迟到的重试。没带 key 的直调/画布提交行为完全不变——
# 助手桥（listening_bridge.generation_submit）会自动按参数内容派生 key。
_IDEMPOTENCY_TTL = 900.0
_IDEMPOTENCY_WAIT = 240.0
_idem_lock = threading.Lock()
_idem_registry: dict[str, dict] = {}


def _idem_prune(now: float) -> None:
    for key in [k for k, v in _idem_registry.items()
                if v.get("done_at") and now - v["done_at"] > _IDEMPOTENCY_TTL]:
        _idem_registry.pop(key, None)


def submit(payload: Optional[dict] = None) -> dict:
    payload = payload or {}
    key = str(payload.get("idempotency_key") or "").strip()
    if not key:
        return _submit_once(payload)
    now = time.time()
    with _idem_lock:
        _idem_prune(now)
        entry = _idem_registry.get(key)
        if entry is None:
            entry = {"event": threading.Event(), "result": None,
                     "error": None, "done_at": 0.0}
            _idem_registry[key] = entry
            owner = True
        else:
            owner = False
    if not owner:
        if not entry["event"].wait(_IDEMPOTENCY_WAIT):
            return {"task_id": "", "status": "submitting",
                    "deduplicated": True, "idempotency_key": key,
                    "message": "相同参数的提交已在服务端处理中（多半在上传参考素材），"
                               "不要重复提交；稍后用 task_list 按 model_id 查任务"}
        if entry["error"] is not None:
            raise entry["error"]
        return {**entry["result"], "deduplicated": True,
                "idempotency_key": key,
                "message": "相同参数已提交过，返回原任务，未重复生成"}
    try:
        result = _submit_once(payload)
    except BaseException as exc:  # noqa: BLE001 - 原样回给等待者再抛
        with _idem_lock:
            if _idem_registry.get(key) is entry:
                _idem_registry.pop(key, None)
        entry["error"] = exc
        entry["event"].set()
        raise
    entry["result"] = result
    entry["done_at"] = time.time()
    entry["event"].set()
    return {**result, "idempotency_key": key}


def _submit_once(payload: Optional[dict] = None) -> dict:
    payload = payload or {}
    if not config.GENERATION_ENABLED:
        raise GenError("生成通道已关闭（SIMPLE_GENERATION_ENABLED=0）")

    raw_options = _ui_options(payload.get("params"))
    model_id = str(payload.get("model_id") or "").strip()
    if not model_id:
        if not any(payload.get(key) for key in LEGACY_KEYS):
            raise GenError("缺少 model_id（或旧格式的 workflow_json）")
        return gen_submit_helpers.submit_legacy(
            payload, raw_options, spec_entries=_spec_entries,
            validate_sync=_validate_sync, legacy_guard=_legacy_guard,
            check_placeholders=_check_placeholders_sync, err_cls=GenError)

    payload = _adopt_refs(_normalize_prompt(payload))
    model = gen_catalog.model(model_id)
    if not model:
        raise GenError(f"未知的模型：{model_id}（见 /api/gen/models）")
    if model.get("enabled") is False:
        raise GenError(f"模型 {model.get('label') or model_id} 已停用：去「模型接入」页重新开启后再用")

    payload = _hoist_top_level_params(model, payload)
    raw_options = _ui_options(payload.get("params"))
    provider = _provider_of(model)
    if _loras_of(payload, model) and str(provider.get("id")) not in gen_resolutions.LOCAL_PROVIDERS:
        raise GenError(
            f"LoRA 只能用在本地 ComfyUI 跑的模型上：{_label(model)} 走的是"
            f"「{provider.get('label') or provider.get('id')}」通道，那边没有本地权重")

    params = payload.get("params") if isinstance(payload.get("params"), dict) else {}
    if gen_resolutions.PARAM in params and str(provider.get("id")) in gen_resolutions.LOCAL_PROVIDERS:
        try:
            params = gen_resolutions.expand(
                model, params, _spec_entries(str(model.get("workflow") or "")))
        except gen_resolutions.ResolutionError as exc:
            raise GenError(str(exc)) from exc
        payload = {**payload, "params": params}

    request = gen_submit_helpers.build_channel_request(
        model, provider, model_id, payload,
        protocol_fn=_protocol_request, external_fn=_external_request,
        local_fn=_local_request, err_cls=GenError)
    from . import plugin_roots
    gen_submit_helpers.finalize_request(
        request, model, payload, raw_options, check_placeholders=_check_placeholders_sync)
    request["root_plugin"] = plugin_roots.pid_for(model)
    task = tasks.submit(request)
    return {**task, "model_id": model_id, "provider": provider.get("id")}


def provider_models(provider_id: str) -> list[dict]:
    """给外部脚本/前端下拉用：某个 provider 下的模型。"""
    return gen_catalog.models(provider=str(provider_id or ""))


def status() -> dict[str, Any]:
    return {"generation": bool(config.GENERATION_ENABLED),
            "comfy_url": config.COMFY_URL,
            "providers": len(gen_catalog.providers()),
            "models": len(gen_catalog.models()),
            "tasks": len(getattr(tasks, "TASKS", {}))}
