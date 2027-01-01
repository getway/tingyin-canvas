# -*- coding: utf-8 -*-
"""本地扩展宿主入口。"""
from __future__ import annotations

import atexit
from typing import Callable

from fastapi import FastAPI
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles

from .registry import ExtRecord, ExtensionRegistry, registry
from .sdk import EXT_API_VERSION, ExtContext

_ATEXIT_REGISTERED = False


def init(*, force: bool = False) -> list[ExtRecord]:
    """发现并装载所有本地扩展（幂等）。"""
    return registry.load_all(force=force)


def mount_app(app: FastAPI, render_html: Callable[..., HTMLResponse]) -> None:
    """把已加载扩展的静态目录、页面、API 路由与生命周期钩子挂到 FastAPI 上。"""
    global _ATEXIT_REGISTERED
    for ext_id, static_dir in registry.statics().items():
        app.mount(
            f"/ext/{ext_id}/static",
            StaticFiles(directory=str(static_dir)),
            name=f"ext-static-{ext_id}",
        )
    for page_path, spec in registry.pages().items():
        def _make_handler(html_path=spec.html_path):
            async def _page():
                return render_html(html_path)
            return _page

        handler = _make_handler()
        app.add_api_route(page_path, handler, methods=["GET"], include_in_schema=False)
        if not page_path.endswith(".html"):
            app.add_api_route(f"{page_path}.html", handler, methods=["GET"], include_in_schema=False)
    for router in registry.routers():
        app.include_router(router)

    @app.on_event("startup")
    def _ext_startup() -> None:
        registry.run_startup()

    @app.on_event("shutdown")
    def _ext_shutdown() -> None:
        registry.run_shutdown()

    if not _ATEXIT_REGISTERED:
        atexit.register(registry.run_shutdown)
        _ATEXIT_REGISTERED = True


__all__ = ["EXT_API_VERSION", "ExtContext", "ExtensionRegistry", "ExtRecord", "init", "mount_app", "registry"]
