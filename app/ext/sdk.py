# -*- coding: utf-8 -*-
"""扩展宿主 SDK（ext_api v2）：向本地扩展暴露稳定主干门面、10 大能力槽与原子提交上下文。

向后兼容 `ext_api: 1`；v2 新增：
  - 扩展间服务总线：`ctx.provide(name, service)` / `ctx.require(name)`
  - 受控配置与密钥：`ctx.store(name)` / `ctx.secrets()`
  - 扩展能力槽：`ctx.nav_item(...)`、`ctx.agent_tool(...)`、`ctx.mcp_tool(...)`、
    `ctx.workflow_dir(...)`、`ctx.tool_link(...)`
"""
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from fastapi import APIRouter

from .. import canvas_store, config, diag, domains, media, procutil, sysenv
from .stores import ExtConfigStore, ExtSecretStore

EXT_API_VERSION = 2

RESERVED_API_PREFIXES: tuple[str, ...] = (
    "/api/auth",
    "/api/setup",
    "/api/mcp",
    "/api/extensions",
    "/api/status",
    "/api/edition",
)


@dataclass
class PageSpec:
    ext_id: str
    path: str
    html_path: Path
    title: str = ""
    nav_match: str = ""


@dataclass
class AssetSpec:
    ext_id: str
    url: str
    pages: tuple[str, ...] = ("h3",)
    defer: bool = True
    # head=True：同步注入 </head> 前（早于首帧渲染）；只给极小引导脚本用，
    # 大脚本不要放这里（会阻塞解析）。普通脚本仍走后置 defer。
    head: bool = False


@dataclass
class SettingsTabSpec:
    ext_id: str
    id: str
    label: str
    page: str
    icon: str = "plug"
    group: str = "link"
    count: str = ""


@dataclass
class NavItemSpec:
    ext_id: str
    id: str
    label: str
    href: str
    icon: str = "box"
    group: str = "扩展"
    order: int = 100
    badge: str = ""


@dataclass
class ChannelProviderSpec:
    ext_id: str
    provider_id: str
    label: str
    source_kind: str = "browser"
    uses_exec_pool: bool = False
    rows: Callable[[set[str]], list[dict[str, Any]]] | None = None
    model_rows: Callable[[], list[dict[str, Any]]] | None = None
    build_request: Callable[[dict[str, Any], dict[str, Any]], dict[str, Any]] | None = None
    capabilities: dict[str, Any] = field(default_factory=dict)
    popover_script: str = ""


@dataclass
class TaskHandlerSpec:
    ext_id: str
    provider_id: str
    label: str
    run: Callable[..., Any]
    recover: Callable[..., dict[str, Any] | None] | None = None
    cancel: Callable[[dict[str, Any]], Any] | None = None
    source_kind: str = "browser"


@dataclass
class AgentProviderSpec:
    ext_id: str
    name: str
    match: Callable[[str], bool]
    stream: Callable[..., Any]
    test: Callable[..., Any]
    vendor_modes: Callable[[], list[tuple[str, dict[str, Any]]]] | None = None
    describe: Callable[[str], dict[str, Any] | None] | None = None
    guide: Callable[[str], dict[str, Any] | None] | None = None
    model_options: Callable[[dict[str, Any]], list[dict[str, Any]]] | None = None
    default_label: Callable[[dict[str, Any]], str] | None = None
    prompt_only: bool = False
    prompt_models: Callable[[], list[dict[str, Any]]] | None = None


@dataclass
class ToolSpec:
    ext_id: str
    name: str
    description: str
    schema: dict[str, Any]
    handler: Callable[[dict[str, Any]], Any]
    write: bool = False
    label: str = ""


@dataclass
class ToolLinkSpec:
    ext_id: str
    slot_id: str
    app_id: str
    label: str = ""


@dataclass
class FeatureSpec:
    ext_id: str
    name: str
    label: str
    tag: str = ""
    summary: str = ""
    detail: str = ""


@dataclass
class ExtPlan:
    """一次 `register(ctx)` 收集的全部声明，校验无误后由注册表原子提交。"""
    ext_id: str
    routers: list[APIRouter] = field(default_factory=list)
    pages: list[PageSpec] = field(default_factory=list)
    static_dir: Path | None = None
    scripts: list[AssetSpec] = field(default_factory=list)
    styles: list[AssetSpec] = field(default_factory=list)
    settings_tabs: list[SettingsTabSpec] = field(default_factory=list)
    nav_items: list[NavItemSpec] = field(default_factory=list)
    channels: list[ChannelProviderSpec] = field(default_factory=list)
    tasks: list[TaskHandlerSpec] = field(default_factory=list)
    agents: list[AgentProviderSpec] = field(default_factory=list)
    agent_tools: list[ToolSpec] = field(default_factory=list)
    mcp_tools: list[ToolSpec] = field(default_factory=list)
    workflow_dirs: list[Path] = field(default_factory=list)
    tool_links: list[ToolLinkSpec] = field(default_factory=list)
    services: dict[str, Any] = field(default_factory=dict)
    features: list[FeatureSpec] = field(default_factory=list)
    on_startup: list[Callable[[], Any]] = field(default_factory=list)
    on_shutdown: list[Callable[[], Any]] = field(default_factory=list)
    on_disable: list[Callable[[], Any]] = field(default_factory=list)


class ExtContext:
    """传给扩展入口 `register(ctx)` 的受控上下文与稳定服务门面。"""

    def __init__(self, ext_id: str, root: Path, manifest: dict[str, Any],
                 sub_enabled: Callable[[str], bool],
                 service_lookup: Callable[[str], Any]):
        self.ext_id = ext_id
        self.root = root.resolve()
        self.manifest = dict(manifest)
        self.api_version = EXT_API_VERSION
        self._sub_enabled = sub_enabled
        self._service_lookup = service_lookup
        self.plan = ExtPlan(ext_id=ext_id)
        self.config = config
        self.diag = diag
        self.media = media
        self.canvas_store = canvas_store
        self.domains = domains
        self.procutil = procutil
        self.sysenv = sysenv

    @property
    def data_dir(self) -> Path:
        sub = str(self.manifest.get("data_subdir") or self.ext_id).strip()
        if not sub or "/" in sub or "\\" in sub or ".." in sub:
            sub = self.ext_id
        return Path(config.DATA_DIR) / sub

    @property
    def static_prefix(self) -> str:
        return f"/ext/{self.ext_id}/static"

    def sub_enabled(self, name: str) -> bool:
        return bool(self._sub_enabled(str(name or "").strip()))

    def store(self, name: str = "config") -> ExtConfigStore:
        return ExtConfigStore(self.ext_id, name=name)

    def secrets(self) -> ExtSecretStore:
        return ExtSecretStore(self.ext_id)

    def provide(self, name: str, service: Any) -> None:
        key = str(name or "").strip()
        if not key:
            raise ValueError("服务名不能为空")
        self.plan.services[key] = service

    def require(self, name: str) -> Any:
        key = str(name or "").strip()
        svc = self._service_lookup(key)
        if svc is None:
            raise LookupError(f"扩展 {self.ext_id} 需要的共享服务尚未注册：{key}")
        return svc

    def resolve_path(self, rel: str) -> Path:
        target = (self.root / str(rel or "").lstrip("/\\")).resolve()
        if target != self.root and self.root not in target.parents:
            raise ValueError(f"扩展 {self.ext_id} 路径越界：{rel}")
        return target

    def bin_path(self, *rel_parts: str) -> Path | None:
        rel = Path(*rel_parts)
        for base in (self.root / "bin", self.root):
            candidate = (base / rel).resolve()
            if (candidate == self.root or self.root in candidate.parents) and candidate.is_file():
                return candidate
        return None

    def router(self, router: APIRouter) -> None:
        self.plan.routers.append(router)

    def static(self, rel_dir: str = "static") -> str:
        target = self.resolve_path(rel_dir)
        if not target.is_dir():
            raise ValueError(f"扩展 {self.ext_id} 静态目录不存在：{rel_dir}")
        self.plan.static_dir = target
        return self.static_prefix

    def page(self, path: str, html_rel: str, *, title: str = "", nav_match: str = "") -> None:
        clean = "/" + str(path or "").strip().lstrip("/")
        if clean == "/":
            raise ValueError(f"扩展 {self.ext_id} 不得覆写根路径 /")
        html_path = self.resolve_path(html_rel)
        if not html_path.is_file():
            raise ValueError(f"扩展 {self.ext_id} 页面文件不存在：{html_rel}")
        self.plan.pages.append(PageSpec(
            ext_id=self.ext_id, path=clean, html_path=html_path,
            title=title, nav_match=nav_match or clean,
        ))

    def script(self, rel_or_url: str, *, pages: tuple[str, ...] = ("h3",),
               defer: bool = True, head: bool = False) -> None:
        self.plan.scripts.append(AssetSpec(
            ext_id=self.ext_id, url=self._asset_url(rel_or_url),
            pages=tuple(pages), defer=defer, head=head,
        ))

    def style(self, rel_or_url: str, *, pages: tuple[str, ...] = ("h3",)) -> None:
        self.plan.styles.append(AssetSpec(
            ext_id=self.ext_id, url=self._asset_url(rel_or_url),
            pages=tuple(pages), defer=False,
        ))

    def settings_tab(self, tab_id: str, label: str, *, page: str,
                     icon: str = "plug", group: str = "link", count: str = "") -> None:
        self.plan.settings_tabs.append(SettingsTabSpec(
            ext_id=self.ext_id, id=str(tab_id), label=str(label),
            page=str(page), icon=str(icon), group=str(group), count=str(count),
        ))

    def nav_item(self, item_id: str, label: str, href: str, *,
                 icon: str = "box", group: str = "扩展", order: int = 100, badge: str = "") -> None:
        self.plan.nav_items.append(NavItemSpec(
            ext_id=self.ext_id, id=str(item_id), label=str(label), href=str(href),
            icon=str(icon), group=str(group), order=int(order), badge=str(badge),
        ))

    def channel_provider(
        self, provider_id: str, *, label: str, source_kind: str = "browser",
        uses_exec_pool: bool = False, rows: Callable | None = None,
        model_rows: Callable | None = None, build_request: Callable | None = None,
        capabilities: dict[str, Any] | None = None, popover_script: str = "",
    ) -> None:
        pop_url = self._asset_url(popover_script) if popover_script else ""
        self.plan.channels.append(ChannelProviderSpec(
            ext_id=self.ext_id, provider_id=str(provider_id), label=str(label),
            source_kind=str(source_kind), uses_exec_pool=bool(uses_exec_pool),
            rows=rows, model_rows=model_rows, build_request=build_request,
            capabilities=dict(capabilities or {}), popover_script=pop_url,
        ))

    def task_handler(
        self, provider_id: str, *, run: Callable[..., Any],
        recover: Callable[..., dict[str, Any] | None] | None = None,
        cancel: Callable[[dict[str, Any]], Any] | None = None,
        source_kind: str = "browser", label: str = "",
    ) -> None:
        self.plan.tasks.append(TaskHandlerSpec(
            ext_id=self.ext_id, provider_id=str(provider_id),
            label=str(label or provider_id), run=run, recover=recover,
            cancel=cancel, source_kind=str(source_kind),
        ))

    def agent_provider(
        self, name: str, *, match: Callable[[str], bool],
        stream: Callable[..., Any], test: Callable[..., Any],
        vendor_modes: Callable | None = None, describe: Callable | None = None,
        guide: Callable | None = None, model_options: Callable | None = None,
        default_label: Callable | None = None,
        prompt_only: bool = False, prompt_models: Callable | None = None,
    ) -> None:
        self.plan.agents.append(AgentProviderSpec(
            ext_id=self.ext_id, name=str(name), match=match, stream=stream,
            test=test, vendor_modes=vendor_modes, describe=describe, guide=guide,
            model_options=model_options, default_label=default_label,
            prompt_only=bool(prompt_only), prompt_models=prompt_models,
        ))

    def agent_tool(self, name: str, *, handler: Callable[[dict[str, Any]], Any],
                   description: str = "", schema: dict[str, Any] | None = None,
                   write: bool = False, label: str = "") -> None:
        self.plan.agent_tools.append(ToolSpec(
            ext_id=self.ext_id, name=str(name), description=str(description),
            schema=dict(schema or {"type": "object", "properties": {}}),
            handler=handler, write=bool(write), label=str(label or name),
        ))

    def mcp_tool(self, name: str, *, handler: Callable[[dict[str, Any]], Any],
                 description: str = "", schema: dict[str, Any] | None = None,
                 write: bool = False, label: str = "") -> None:
        self.plan.mcp_tools.append(ToolSpec(
            ext_id=self.ext_id, name=str(name), description=str(description),
            schema=dict(schema or {"type": "object", "properties": {}}),
            handler=handler, write=bool(write), label=str(label or name),
        ))

    def workflow_dir(self, rel_dir: str) -> None:
        target = self.resolve_path(rel_dir)
        if not target.is_dir():
            raise ValueError(f"扩展 {self.ext_id} 工作流目录不存在：{rel_dir}")
        self.plan.workflow_dirs.append(target)

    def tool_link(self, slot_id: str, *, app_id: str, label: str = "") -> None:
        self.plan.tool_links.append(ToolLinkSpec(
            ext_id=self.ext_id, slot_id=str(slot_id), app_id=str(app_id), label=str(label),
        ))

    def feature(self, name: str, *, label: str, tag: str = "",
                summary: str = "", detail: str = "") -> None:
        self.plan.features.append(FeatureSpec(
            ext_id=self.ext_id, name=str(name), label=str(label),
            tag=str(tag), summary=str(summary), detail=str(detail),
        ))

    def on_startup(self, fn: Callable[[], Any]) -> None:
        self.plan.on_startup.append(fn)

    def on_shutdown(self, fn: Callable[[], Any]) -> None:
        self.plan.on_shutdown.append(fn)

    def on_disable(self, fn: Callable[[], Any]) -> None:
        self.plan.on_disable.append(fn)

    def _asset_url(self, rel_or_url: str) -> str:
        raw = str(rel_or_url or "").strip()
        if raw.startswith("/ext/") or raw.startswith("/static/"):
            return raw
        return f"{self.static_prefix}/{raw.lstrip('/')}"
