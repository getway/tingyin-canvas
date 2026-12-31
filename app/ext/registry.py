# -*- coding: utf-8 -*-
"""扩展宿主注册表（v2）：DAG 拓扑装载、共享服务总线、10 大能力槽查询与生命周期管理。"""
from __future__ import annotations

import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from fastapi import APIRouter

from .. import __version__, diag
from . import loader
from .manifest import ManifestError, check_deps, load_manifest
from .sdk import (
    RESERVED_API_PREFIXES,
    AgentProviderSpec,
    AssetSpec,
    ChannelProviderSpec,
    ExtContext,
    ExtPlan,
    FeatureSpec,
    NavItemSpec,
    PageSpec,
    SettingsTabSpec,
    TaskHandlerSpec,
    ToolLinkSpec,
    ToolSpec,
)
from .topo import resolve_order

STATE_FILE = loader.STATE_FILE


@dataclass
class ExtRecord:
    ext_id: str
    root: Path
    manifest: dict[str, Any]
    enabled: bool = True
    status: str = "loaded"  # loaded | disabled | missing_deps | missing_requires | error
    error: str = ""
    missing_deps: list[str] = field(default_factory=list)
    plan: ExtPlan | None = None


class ExtensionRegistry:
    """主干唯一的扩展能力注册与查询表。"""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._loaded = False
        self._started = False
        self.reset()

    def reset(self) -> None:
        with self._lock:
            self._loaded = False
            self._started = False
            self._records: dict[str, ExtRecord] = {}
            # 同 id 多份副本被优先级遮蔽的记录（见 docs/UI-CORE-PLUGIN-BOUNDARY.md：
            # 静默遮蔽会让同一扩展在两个版本之间乱跳，必须显式可见）
            self._shadowed: list[dict[str, Any]] = []
            self._routers: list[APIRouter] = []
            self._pages: dict[str, PageSpec] = {}
            self._statics: dict[str, Path] = {}
            self._scripts: list[AssetSpec] = []
            self._styles: list[AssetSpec] = []
            self._settings_tabs: list[SettingsTabSpec] = []
            self._nav_items: list[NavItemSpec] = []
            self._channels: dict[str, ChannelProviderSpec] = {}
            self._tasks: dict[str, TaskHandlerSpec] = {}
            self._agents: dict[str, AgentProviderSpec] = {}
            self._agent_tools: dict[str, ToolSpec] = {}
            self._mcp_tools: dict[str, ToolSpec] = {}
            self._workflow_dirs: list[Path] = []
            self._tool_links: list[ToolLinkSpec] = []
            self._services: dict[str, Any] = {}
            self._features: dict[str, FeatureSpec] = {}
            self._startup_hooks: list[tuple[str, Any]] = []
            self._shutdown_hooks: list[tuple[str, Any]] = []
            self._disable_hooks: dict[str, list[Any]] = {}

    def state_path(self) -> Path:
        return loader.state_path()

    def discover_dirs(self) -> list[Path]:
        return loader.discover_dirs()

    def _collect_manifests(self) -> dict[str, tuple[Path, dict[str, Any]]]:
        parsed: dict[str, tuple[Path, dict[str, Any]]] = {}
        for ext_dir in self.discover_dirs():
            try:
                mf = load_manifest(ext_dir, core_version=__version__)
            except ManifestError as exc:
                fid = ext_dir.name
                self._records[fid] = ExtRecord(
                    ext_id=fid, root=ext_dir, manifest={"id": fid, "name": fid},
                    enabled=False, status="error", error=str(exc),
                )
                diag.note(f"ext.manifest.{fid}", exc)
                continue
            if mf["id"] not in parsed:
                parsed[mf["id"]] = (ext_dir, mf)
            else:
                kept_dir, kept_mf = parsed[mf["id"]]
                entry = {
                    "ext_id": mf["id"],
                    "kept": str(kept_dir),
                    "kept_version": str(kept_mf.get("version", "?")),
                    "shadowed": str(ext_dir),
                    "shadowed_version": str(mf.get("version", "?")),
                }
                self._shadowed.append(entry)
                diag.note(
                    f"ext.shadowed.{mf['id']}",
                    detail=(f"保留 {kept_dir} v{entry['kept_version']}，"
                            f"遮蔽 {ext_dir} v{entry['shadowed_version']}；"
                            "同 id 多副本会让版本乱跳，请删多余副本"),
                )
        return parsed

    def shadowed(self) -> list[dict[str, Any]]:
        """同 id 被遮蔽的扩展副本清单（保留份/被遮蔽份及各自版本）。"""
        return list(self._shadowed)

    def load_all(self, *, force: bool = False) -> list[ExtRecord]:
        """两阶段装载：先读全部清单做 DAG 拓扑排序，再按依赖顺序原子装载。"""
        with self._lock:
            if self._loaded and not force:
                return list(self._records.values())
            if force:
                self.reset()
            state = loader.read_state()
            parsed = self._collect_manifests()
            active_mfs: dict[str, dict[str, Any]] = {}
            for ext_id, (ext_dir, mf) in parsed.items():
                if not loader.is_enabled(state, ext_id):
                    self._records[ext_id] = ExtRecord(
                        ext_id=ext_id, root=ext_dir, manifest=mf,
                        enabled=False, status="disabled",
                    )
                else:
                    active_mfs[ext_id] = mf

            order, blocked = resolve_order(active_mfs)
            for ext_id, reason in blocked.items():
                ext_dir, mf = parsed[ext_id]
                self._records[ext_id] = ExtRecord(
                    ext_id=ext_id, root=ext_dir, manifest=mf,
                    enabled=True, status="missing_requires", error=reason,
                )
                diag.note(f"ext.requires.{ext_id}", RuntimeError(reason))

            for ext_id in order:
                ext_dir, mf = parsed[ext_id]
                bad_dep = self._failed_dep(mf)
                if bad_dep:
                    self._records[ext_id] = ExtRecord(
                        ext_id=ext_id, root=ext_dir, manifest=mf,
                        enabled=True, status="missing_requires",
                        error=f"前置扩展 {bad_dep} 未能加载",
                    )
                    continue
                self._load_one(ext_dir, mf)
            self._loaded = True
            return list(self._records.values())

    def _failed_dep(self, mf: dict[str, Any]) -> str:
        for req in mf.get("requires") or []:
            rid = str(req.get("id") or "")
            rec = self._records.get(rid)
            if rec is None or rec.status != "loaded":
                return rid
        return ""

    def _load_one(self, ext_dir: Path, manifest: dict[str, Any]) -> None:
        ext_id = manifest["id"]
        loader.prepend_sys_path(ext_dir)
        missing = check_deps(manifest["deps"])
        if missing:
            hint = f"缺少依赖：{', '.join(missing)}（请安装该扩展的 requirements-ext.txt）"
            self._records[ext_id] = ExtRecord(
                ext_id=ext_id, root=ext_dir, manifest=manifest,
                enabled=True, status="missing_deps", error=hint, missing_deps=missing,
            )
            diag.note(f"ext.deps.{ext_id}", RuntimeError(hint))
            return
        try:
            fn = loader.resolve_entry(manifest["entry"])
            ctx = ExtContext(
                ext_id, ext_dir, manifest,
                lambda sub, eid=ext_id: loader.sub_enabled(eid, sub),
                lambda svc_name: self._services.get(svc_name),
            )
            fn(ctx)
            self._validate_plan(ctx.plan)
            self._commit_plan(ctx.plan)
            self._records[ext_id] = ExtRecord(
                ext_id=ext_id, root=ext_dir, manifest=manifest,
                enabled=True, status="loaded", plan=ctx.plan,
            )
        except Exception as exc:  # noqa: BLE001 - 单个扩展异常绝不拖垮主服务
            self._records[ext_id] = ExtRecord(
                ext_id=ext_id, root=ext_dir, manifest=manifest,
                enabled=True, status="error", error=str(exc),
            )
            diag.note(f"ext.load.{ext_id}", exc)

    def _validate_plan(self, plan: ExtPlan) -> None:
        for router in plan.routers:
            for route in getattr(router, "routes", []):
                path = str(getattr(route, "path", "") or "")
                if any(path == p or path.startswith(p + "/") for p in RESERVED_API_PREFIXES):
                    raise ValueError(f"扩展 {plan.ext_id} 路由冲突于保留前缀：{path}")
        checks = (
            (plan.pages, lambda p: p.path, self._pages, "页面路径"),
            (plan.channels, lambda c: c.provider_id, self._channels, "渠道 provider"),
            (plan.tasks, lambda t: t.provider_id, self._tasks, "任务 handler"),
            (plan.agents, lambda a: a.name, self._agents, "助手 provider"),
        )
        for items, key_fn, existing, label in checks:
            for item in items:
                k = key_fn(item)
                if k in existing:
                    raise ValueError(f"扩展 {plan.ext_id} {label}冲突：{k}")
        for name in plan.services:
            if name in self._services:
                raise ValueError(f"扩展 {plan.ext_id} 共享服务名冲突：{name}")

    def _commit_plan(self, plan: ExtPlan) -> None:
        self._routers.extend(plan.routers)
        for page in plan.pages:
            self._pages[page.path] = page
        if plan.static_dir is not None:
            self._statics[plan.ext_id] = plan.static_dir
        self._scripts.extend(plan.scripts)
        self._styles.extend(plan.styles)
        self._settings_tabs.extend(plan.settings_tabs)
        self._nav_items.extend(plan.nav_items)
        for ch in plan.channels:
            self._channels[ch.provider_id] = ch
        for th in plan.tasks:
            self._tasks[th.provider_id] = th
        for ag in plan.agents:
            self._agents[ag.name] = ag
        for t in plan.agent_tools:
            self._agent_tools[t.name] = t
        for t in plan.mcp_tools:
            self._mcp_tools[t.name] = t
        self._workflow_dirs.extend(plan.workflow_dirs)
        self._tool_links.extend(plan.tool_links)
        self._services.update(plan.services)
        for feat in plan.features:
            self._features[feat.name] = feat
        for fn in plan.on_startup:
            self._startup_hooks.append((plan.ext_id, fn))
        for fn in plan.on_shutdown:
            self._shutdown_hooks.append((plan.ext_id, fn))
        if plan.on_disable:
            self._disable_hooks[plan.ext_id] = list(plan.on_disable)

    def run_startup(self) -> None:
        with self._lock:
            if self._started:
                return
            self._started = True
            hooks = list(self._startup_hooks)
        for ext_id, fn in hooks:
            try:
                fn()
            except Exception as exc:  # noqa: BLE001
                diag.note(f"ext.startup.{ext_id}", exc)

    def run_shutdown(self) -> None:
        with self._lock:
            hooks = list(reversed(self._shutdown_hooks))
            self._started = False
        for ext_id, fn in hooks:
            try:
                fn()
            except Exception as exc:  # noqa: BLE001
                diag.note(f"ext.shutdown.{ext_id}", exc)

    def set_enabled(self, ext_id: str, enabled: bool,
                    sub_features: dict[str, bool] | None = None) -> dict[str, Any]:
        self.ensure_loaded()
        with self._lock:
            if ext_id not in self._records:
                raise KeyError(f"找不到扩展：{ext_id}")
            state = loader.read_state()
            exts = state.setdefault("extensions", {})
            slot = exts.get(ext_id) if isinstance(exts.get(ext_id), dict) else {}
            slot["enabled"] = bool(enabled)
            if isinstance(sub_features, dict):
                cur = slot.get("sub_features") if isinstance(slot.get("sub_features"), dict) else {}
                for k, v in sub_features.items():
                    cur[str(k)] = bool(v)
                slot["sub_features"] = cur
            exts[ext_id] = slot
            loader.write_state(state)
            disable_hooks = list(self._disable_hooks.get(ext_id) or []) if not enabled else []
        for fn in disable_hooks:
            try:
                fn()
            except Exception as exc:  # noqa: BLE001
                diag.note(f"ext.disable.{ext_id}", exc)
        return {"id": ext_id, "enabled": bool(enabled), "restart_required": True}

    def ensure_loaded(self) -> None:
        if not self._loaded:
            self.load_all()

    def list_extensions(self) -> list[dict[str, Any]]:
        self.ensure_loaded()
        return [{
            "id": rec.ext_id,
            "name": rec.manifest.get("name") or rec.ext_id,
            "version": rec.manifest.get("version") or "", "release_version": rec.manifest.get("release_version") or "",
            "description": rec.manifest.get("description") or "",
            "tier": rec.manifest.get("tier") or rec.manifest.get("edition_tier") or "community",
            "edition_tier": rec.manifest.get("edition_tier") or "community",
            "enabled": rec.enabled,
            "status": rec.status,
            "error": rec.error,
            "missing_deps": list(rec.missing_deps),
            "requires": list(rec.manifest.get("requires") or []),
            "sub_features": loader.sub_states(rec.ext_id, rec.manifest),
            "root": str(rec.root),
        } for rec in self._records.values()]

    def service(self, name: str) -> Any:
        self.ensure_loaded()
        return self._services.get(str(name or ""))

    def routers(self) -> list[APIRouter]:
        return list(self._routers)

    def pages(self) -> dict[str, PageSpec]:
        return dict(self._pages)

    def statics(self) -> dict[str, Path]:
        return dict(self._statics)

    def feature_specs(self) -> dict[str, FeatureSpec]:
        self.ensure_loaded()
        return dict(self._features)

    def has_feature(self, name: str) -> bool:
        self.ensure_loaded()
        return str(name or "") in self._features

    def has_internal_extension(self) -> bool:
        self.ensure_loaded()
        return any(
            rec.status == "loaded"
            and (rec.manifest.get("tier") or rec.manifest.get("edition_tier")) in ("internal", "pro")
            for rec in self._records.values()
        )

    def channel_providers(self) -> list[ChannelProviderSpec]:
        self.ensure_loaded()
        return list(self._channels.values())

    def channel_provider_of(self, provider_id: str) -> ChannelProviderSpec | None:
        self.ensure_loaded()
        return self._channels.get(str(provider_id or ""))

    def channel_provider_for_model(self, model: dict[str, Any]) -> ChannelProviderSpec | None:
        self.ensure_loaded()
        pid = str((model or {}).get("provider") or "")
        if pid in self._channels:
            return self._channels[pid]
        caps = (model or {}).get("capabilities") or {}
        for spec in self._channels.values():
            if spec.source_kind and caps.get(spec.source_kind):
                return spec
        return None

    def channel_rows(self, used: set[str] | None = None) -> list[dict[str, Any]]:
        self.ensure_loaded()
        out, used_set = [], set(used or ())
        for spec in self._channels.values():
            if not spec.rows:
                continue
            try:
                rows = spec.rows(used_set) or []
            except Exception as exc:  # noqa: BLE001
                diag.note(f"ext.channels.{spec.ext_id}", exc)
                continue
            out.extend(r for r in rows if isinstance(r, dict) and str(r.get("id") or "") not in used_set)
        return out

    def gen_models(self) -> list[dict[str, Any]]:
        self.ensure_loaded()
        out = []
        for spec in self._channels.values():
            if not spec.model_rows:
                continue
            try:
                rows = spec.model_rows() or []
            except Exception as exc:  # noqa: BLE001
                diag.note(f"ext.gen_models.{spec.ext_id}", exc)
                continue
            out.extend(r for r in rows if isinstance(r, dict))
        return out

    def uses_exec_pool(self, provider_id: str) -> bool:
        self.ensure_loaded()
        spec = self._channels.get(str(provider_id or ""))
        return True if spec is None else bool(spec.uses_exec_pool)

    def task_handler_of(self, provider_id: str) -> TaskHandlerSpec | None:
        self.ensure_loaded()
        return self._tasks.get(str(provider_id or ""))

    def task_source_of(self, task: dict[str, Any]) -> str:
        self.ensure_loaded()
        pid = str((task or {}).get("provider") or "")
        ttype = str((task or {}).get("type") or "")
        spec = self._tasks.get(pid) or self._tasks.get(ttype)
        return spec.source_kind if spec else str((task or {}).get("source_kind") or "")

    def agent_provider_for(self, agent_type: str) -> AgentProviderSpec | None:
        self.ensure_loaded()
        kind = str(agent_type or "").strip().lower()
        for spec in self._agents.values():
            try:
                if kind and spec.match(kind):
                    return spec
            except Exception as exc:  # noqa: BLE001
                diag.note(f"ext.agent_match.{spec.ext_id}", exc)
        return None

    def agent_vendor_modes(self) -> list[tuple[str, dict[str, Any]]]:
        self.ensure_loaded()
        out = []
        for spec in self._agents.values():
            if not spec.vendor_modes:
                continue
            try:
                out.extend(spec.vendor_modes() or [])
            except Exception as exc:  # noqa: BLE001
                diag.note(f"ext.agent_vendors.{spec.ext_id}", exc)
        return out

    def prompt_models(self) -> list[dict[str, Any]]:
        self.ensure_loaded()
        out: list[dict[str, Any]] = []
        for spec in self._agents.values():
            if not spec.prompt_models:
                continue
            try:
                rows = spec.prompt_models() or []
            except Exception as exc:  # noqa: BLE001
                diag.note(f"ext.prompt_models.{spec.ext_id}", exc)
                continue
            for row in rows:
                if isinstance(row, dict) and row.get("provider"):
                    out.append({**row, "ext_id": spec.ext_id, "prompt_only": True})
        return out

    def resolve_prompt_model(self, provider: str = "", model: str = "") -> tuple[dict[str, Any], str] | None:
        rows = self.prompt_models()
        want = str(provider or "").strip()
        hit = next((r for r in rows if want and str(r.get("provider") or "") == want), None)
        if hit is None and not want and rows:
            hit = rows[0]
        if hit is None or not isinstance(hit.get("agent"), dict):
            return None
        return dict(hit["agent"]), str(model or hit.get("model") or "web")

    def agent_tools(self) -> dict[str, ToolSpec]:
        self.ensure_loaded()
        return dict(self._agent_tools)

    def mcp_tools(self) -> dict[str, ToolSpec]:
        self.ensure_loaded()
        return dict(self._mcp_tools)

    def workflow_dirs(self) -> list[Path]:
        self.ensure_loaded()
        return list(self._workflow_dirs)

    def tool_links(self) -> list[ToolLinkSpec]:
        self.ensure_loaded()
        return list(self._tool_links)

    def ui_manifest(self) -> dict[str, Any]:
        from . import ui_manifest as _ui
        self.ensure_loaded()
        return _ui.build_ui_manifest(self)

    def page_inject_tags(self, page_key: str) -> tuple[list[str], list[str], list[str]]:
        """返回 (styles, head_scripts, body_scripts)。"""
        from . import ui_manifest as _ui
        return _ui.build_page_inject_tags(self, page_key)


registry = ExtensionRegistry()
