# -*- coding: utf-8 -*-
"""生成提交拆出的子步骤（从 gen_api 拆出，保持 R11 体积上限与单向依赖）。"""
from __future__ import annotations

from typing import Any, Callable

from . import (anchor_overlap, comfy, ext, gen_resolutions, h3_engine,
               native_models, plugin_roots, tasks, tela_studio, workflow_spec)


def bind_local_params(model_label: str, entries: Any, params: dict,
                      variables: dict, payload: dict, generic_keys: Any,
                      err_cls: type[Exception]) -> dict:
    """校验并绑定本地契约参数与提示词，返回节点补丁 dict。"""
    node_patch: dict = {}
    for name in list(variables):
        if str(name) in generic_keys and not workflow_spec.has_public_entry(entries, str(name)):
            raise err_cls(
                f"{model_label} 不支持参数 {name}；"
                f"可用：{', '.join(workflow_spec.public_entries(entries))}")
    for key, value in params.items():
        name = str(key)
        if name.isdigit() or "." in name:
            node_patch[name] = value
            continue
        if not workflow_spec.has_public_entry(entries, name):
            raise err_cls(
                f"{model_label} 不支持参数 {name}；"
                f"可用：{', '.join(workflow_spec.public_entries(entries))}")
        variables[name] = value
    prompt = str(payload.get("prompt") or "").strip()
    if prompt:
        if not workflow_spec.has_public_entry(entries, "prompt"):
            raise err_cls(f"{model_label} 的契约里没有提示词槽，不能用 prompt 传")
        variables.setdefault("prompt", prompt)
    return node_patch


def submit_legacy(payload: dict, raw_options: dict, *,
                  spec_entries: Callable, validate_sync: Callable,
                  legacy_guard: Callable, check_placeholders: Callable,
                  err_cls: type[Exception]) -> dict:
    """旧格式（画布 inline workflow_json）提交路径。"""
    from . import app_exec as _app_exec
    template = str(payload.get("type") or "").strip()
    channel_id = str(payload.get("channel_id") or "").strip()
    channel_node = str(payload.get("channel_node") or "").strip()
    legacy = {
        **payload, "ui_options": raw_options,
        "root_plugin": plugin_roots.DEFAULT_ROOT,
        "model_id": f"template/{template}" if template else "",
        "exec_targets": _app_exec.channel_keys(channel_id, channel_node),
        "channel_id": channel_id, "channel_node": channel_node,
    }
    legacy_workflow = str(payload.get("workflow_json") or "")
    legacy_entries = spec_entries(legacy_workflow) if legacy_workflow else None
    legacy_vars = payload.get("vars") if isinstance(payload.get("vars"), dict) else {}
    legacy_patch = payload.get("params") if isinstance(payload.get("params"), dict) else {}
    filled = payload.get("filled") if isinstance(payload.get("filled"), dict) else {}
    legacy_prompt = next(
        (str(v) for v in (payload.get("prompt"), filled.get("prompt")) if v not in (None, "")),
        None)
    if legacy_prompt is None and ("prompt" in payload or "prompt" in filled):
        legacy_prompt = ""
    validate_sync({}, legacy_entries, dict(legacy_vars), legacy_patch,
                  prompt_given=("prompt" in payload or "prompt" in legacy_vars or "prompt" in filled),
                  workflow=legacy_workflow, prompt_text=legacy_prompt)
    legacy_guard(template, legacy_workflow, legacy_entries, legacy_vars, legacy_patch, filled)
    check_placeholders(legacy_workflow, legacy["exec_targets"])
    targets = _app_exec.target_of_keys(legacy["exec_targets"])
    try:
        with comfy.target_scope(targets[0] if targets else None):
            legacy = anchor_overlap.compensate(legacy_workflow, legacy)
    except anchor_overlap.AnchorError as exc:
        raise err_cls(str(exc)) from exc
    return tasks.submit(legacy)


def build_channel_request(model: dict, provider: dict, model_id: str, payload: dict, *,
                          protocol_fn: Callable, external_fn: Callable,
                          local_fn: Callable, err_cls: type[Exception]) -> dict:
    """按 provider / protocol / 本地 ComfyUI 路由构建任务请求。"""
    engines = {"native": native_models, "h3": h3_engine, "tela-studio": tela_studio}
    ext_ch = ext.registry.channel_provider_of(str(provider.get("id") or ""))
    if provider.get("id") in engines:
        try:
            return engines[provider["id"]].build(model_id, payload)
        except (h3_engine.EngineError, ValueError) as exc:
            raise err_cls(str(exc)) from exc
    if ext_ch is not None and ext_ch.build_request is not None:
        return ext_ch.build_request(model, payload)
    if model.get("protocol_v2") or (model.get("capabilities") or {}).get("protocol_v2"):
        return protocol_fn(model, payload)
    if str(model.get("source_kind") or "") == "external" or \
            (model.get("capabilities") or {}).get("external"):
        return external_fn(model, payload)
    from . import app_exec as _app_exec
    with comfy.upload_multi_scope(_app_exec.upload_targets(
            model, str(payload.get("channel_id") or ""),
            str(payload.get("channel_node") or ""))):
        request = local_fn(model, payload)
        try:
            return anchor_overlap.compensate(str(model.get("workflow") or ""), request)
        except anchor_overlap.AnchorError as exc:
            raise err_cls(str(exc)) from exc


def finalize_request(request: dict, model: dict, payload: dict, raw_options: dict, *,
                     check_placeholders: Callable) -> dict:
    """补齐 ui_options / mute_audio / exec_targets / root_plugin 与占位符检查。"""
    from . import app_exec
    request["ui_options"] = raw_options
    if isinstance(payload.get("params"), dict) and "mute_audio" in payload["params"]:
        request["mute_audio"] = payload["params"]["mute_audio"]
    req_provider = str(request.get("provider") or "")
    if req_provider in ("native", "tela-studio") or not ext.registry.uses_exec_pool(req_provider):
        request["exec_targets"] = []
    else:
        request["exec_targets"] = app_exec.resolve_run(
            model, payload.get("channel_id"), str(payload.get("channel_node") or ""))
    if req_provider in gen_resolutions.LOCAL_PROVIDERS:
        check_placeholders(str(request.get("workflow_json") or ""), request.get("exec_targets"))
    return request
